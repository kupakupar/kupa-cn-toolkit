const fs = require('fs');
const path = require('path');

const DICTS_FOLDER = 'dicts';

const SIGNATURE_START = "'__ANTIGRAVITY_CHINESE_LOCALIZATION_START__';";
const SIGNATURE_END = "'__ANTIGRAVITY_CHINESE_LOCALIZATION_END__';";

function normalizeText(text) {
    if (!text) return "";
    return text.replace(/\s+/g, ' ')
               .trim()
               .replace(/’/g, "'")
               .replace(/‘/g, "'")
               .replace(/“/g, '"')
               .replace(/”/g, '"')
               .replace(/…/g, '...');
}

function loadDictionary() {
    const totalMap = {};
    const dictsDir = path.join(__dirname, DICTS_FOLDER);
    if (fs.existsSync(dictsDir)) {
        const files = fs.readdirSync(dictsDir).filter(file => file.endsWith('.json')).sort();
        for (const file of files) {
            try {
                const filePath = path.join(dictsDir, file);
                const fileContent = fs.readFileSync(filePath, 'utf-8');
                const data = JSON.parse(fileContent);
                for (const [k, v] of Object.entries(data)) {
                    const normK = normalizeText(k);
                    if (normK) totalMap[normK] = v;
                }
            } catch (e) {
                console.error(`[Localization] Failed to parse dictionary file ${file}:`, e.message);
            }
        }
    }
    delete totalMap[normalizeText('Antigravity')];
    return totalMap;
}

function generateJs() {
    const fullDict = loadDictionary();
    const dictJson = JSON.stringify(fullDict);

    const jsSource = `${SIGNATURE_START}
(() => {
    const isAllowedLocalizationContext = () => {
        try {
            const loc = globalThis.location;
            if (!loc) return false;
            const protocol = typeof loc.protocol === 'string' ? loc.protocol.toLowerCase() : '';
            if (protocol === 'plugin:') return true;
            if (protocol === 'http:' || protocol === 'https:') {
                const host = typeof loc.hostname === 'string' ? loc.hostname.toLowerCase() : '';
                return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1' || host.endsWith('.localhost');
            }
            return false;
        } catch (e) {
            return false;
        }
    };
    if (!isAllowedLocalizationContext()) return;

    const map = new Map(Object.entries(DICT_PLACEHOLDER));
    const lowerMap = new Map();
    for (const [k, v] of map.entries()) lowerMap.set(k.toLowerCase(), v);

    const longEntries = [];
    for (const entry of map.entries()) {
        if (entry[0].length > 20) longEntries.push(entry);
    }
    longEntries.sort((a, b) => b[0].length - a[0].length);
    const LONG_TOKEN_RE = /[A-Za-z0-9_]{3,}/g;
    const longTokenFreq = new Map();
    const longEntryTokens = new Array(longEntries.length);
    for (let i = 0; i < longEntries.length; i++) {
        const toks = longEntries[i][0].match(LONG_TOKEN_RE);
        longEntryTokens[i] = toks;
        if (toks) {
            const seenTok = new Set(toks);
            for (const tk of seenTok) {
                longTokenFreq.set(tk, (longTokenFreq.get(tk) || 0) + 1);
            }
        }
    }
    const longEntriesByToken = new Map();
    const longEntriesFallback = [];
    for (let i = 0; i < longEntries.length; i++) {
        const toks = longEntryTokens[i];
        if (!toks || toks.length === 0) {
            longEntriesFallback.push(i);
            continue;
        }
        let bestTok = toks[0];
        let bestFreq = longTokenFreq.get(bestTok) || 999999;
        for (let j = 1; j < toks.length; j++) {
            const f = longTokenFreq.get(toks[j]) || 999999;
            if (f < bestFreq || (f === bestFreq && toks[j].length > bestTok.length)) {
                bestTok = toks[j];
                bestFreq = f;
            }
        }
        let bucket = longEntriesByToken.get(bestTok);
        if (!bucket) {
            bucket = [];
            longEntriesByToken.set(bestTok, bucket);
        }
        bucket.push(i);
    }
    const translatedValues = new WeakMap();
    const translatedAttrValues = new WeakMap();
    const longScannedValues = new WeakMap();
    const unmatchedLongStrings = new Set();
    let blockedCacheVersion = 4;
    let domMutationEpoch = 0;
    let inInitialTreeWalk = false;
    const blockedZoneCache = new WeakMap();
    const skillContextCache = new WeakMap();
    const toolGroupHeaderCache = new WeakMap();
    const toolActivityContextCache = new WeakMap();
    const contentBodyCache = new WeakMap();
    const menuContextCache = new WeakMap();

    const ASCII_LETTER_RE = /[a-zA-Z]/;
    const NEEDS_NORM_RE = /(?:^\\s|\\s$|[^\\S ]|  |[‘’“”…])/;
    const TRANSLATABLE_ATTRS = ['placeholder', 'aria-placeholder', 'data-placeholder', 'title', 'aria-label', 'data-tooltip'];
    const PLACEHOLDER_ATTRS = ['placeholder', 'aria-placeholder', 'data-placeholder'];
    const ATTR_DYNAMIC_OVERRIDE_KEYS = new Set([
        'ask anything',
        'all changes since the branch point',
        'side question answered.',
        'usage',
        'started from',
        'started during',
        'no suggestions.',
        'added (staged)',
        'untracked (unstaged)',
        'searching...',
        'searching…',
        'searching'
    ]);

    const BLOCKED_CLASSES = ['monaco-editor', 'editor-container', 'terminal', 'output-view', 'debug-console', 'code-view', 'artifact-container', 'suggest-widget'];
    const HARD_PRUNED_CLASS_REGEX = /(?:^|\\s)(?:view-lines|view-line|view-overlays|lines-content|margin|margin-view-overlays|minimap|decorationsOverviewRuler|cursors-layer|monaco-tokenized-source|code-block|code-line|line-content|line-number|xterm|terminal|output-view|debug-console|material-symbols(?:-[a-z]+)?|material-icons(?:-[a-z]+)?|codicon(?:-[a-z]+)?|google-symbols)(?:\\s|$)/;
    const BLOCKED_TAGS = ['SCRIPT', 'STYLE', 'CODE', 'PRE', 'INPUT', 'TEXTAREA', 'SVG', 'CANVAS', 'SYMBOL', 'PATH'];
    const BLOCKED_TAGS_SET = new Set(BLOCKED_TAGS);
    const AUTO_TRANSLATE_PROTECTED_TAGS = new Set(['CODE', 'PRE', 'INPUT', 'TEXTAREA']);
    const BLOCKED_TEST_IDS = new Set(['user-input-step']);
    const SKIP_TRANSLATION_ATTR = 'data-ag-localization-skip';

    function getCacheEpochKey() {
        return blockedCacheVersion * 1048576 + (domMutationEpoch & 1048575);
    }

    function norm(s) {
        if (!s) return '';
        if (!NEEDS_NORM_RE.test(s)) return s;
        return s.replace(/\\s+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, '...').trim();
    }

    // Long dictionary entries may be replaced inside surrounding UI text, but
    // they must not match inside a larger English identifier or word.
    function replaceLongDictionaryEntry(value, key, translated) {
        if (!value || !key || !value.includes(key)) return value;

        const asciiWord = /[A-Za-z0-9_]/;
        const needsLeftBoundary = asciiWord.test(key[0]);
        const needsRightBoundary = asciiWord.test(key[key.length - 1]);
        let searchFrom = 0;
        let result = '';
        let changed = false;

        while (searchFrom < value.length) {
            const index = value.indexOf(key, searchFrom);
            if (index === -1) break;

            const end = index + key.length;
            const hasLeftBoundary = !needsLeftBoundary || index === 0 || !asciiWord.test(value[index - 1]);
            const hasRightBoundary = !needsRightBoundary || end === value.length || !asciiWord.test(value[end]);
            if (hasLeftBoundary && hasRightBoundary) {
                result += value.slice(searchFrom, index) + translated;
                searchFrom = end;
                changed = true;
            } else {
                result += value.slice(searchFrom, index + 1);
                searchFrom = index + 1;
            }
        }

        return changed ? result + value.slice(searchFrom) : value;
    }

    function translateWithShortcut(val) {
        if (!val) return null;
        let match = val.match(/^(.+?)\\s*\\((Ctrl|Cmd|Alt|Shift|⌘|⌥|⇧|⌃)\\+?([^)]*)\\)$/i);
        if (match) {
            const prefix = match[1].trim();
            const normPref = norm(prefix);
            const lowerPref = normPref.toLowerCase();
            let transPref = null;
            if (map.has(normPref)) {
                transPref = map.get(normPref);
            } else if (lowerMap.has(lowerPref)) {
                transPref = lowerMap.get(lowerPref);
            }
            if (transPref) {
                return transPref + " (" + match[2] + (match[3] ? "+" + match[3] : "") + ")";
            }
        }
        match = val.match(/^(.+?)\\s+((?:(?:Ctrl|Cmd|Alt|Shift|⌘|⌥|⇧|⌃)\\+)+[A-Za-z0-9;,.\\/-]+)$/i);
        if (match) {
            const prefix = match[1].trim();
            const normPref = norm(prefix);
            const lowerPref = normPref.toLowerCase();
            let transPref = null;
            if (map.has(normPref)) {
                transPref = map.get(normPref);
            } else if (lowerMap.has(lowerPref)) {
                transPref = lowerMap.get(lowerPref);
            }
            if (transPref) {
                return transPref + " " + match[2];
            }
        }
        return null;
    }

    // Git refs are runtime identifiers, so translate only the bounded UI
    // sentence around them and preserve the ref or remote name verbatim.
    function getCommitSummaryParts(value) {
        const normalized = norm(value);
        const match = normalized.match(/^(?:Commit|提交)\\s*(\\d+)\\s*(?:files?|个文件)\\s*(?:changes?|更改)\\s*to\\s*((?:↗\\s*)?\\S+)$/i);
        return match ? { count: match[1], target: match[2] } : null;
    }

    const VC_UI_PREFIX_RE = /^(?:All\\s+changes|Publish(?:ed)?\\s|Push(?:ed)?\\s|Committed\\s|Amended\\s|Commit\\s|提交)/i;
    const VC_FILE_STATUS_TAG_MAP = {
        'uncommitted': '(未提交)',
        'unstaged': '(未暂存)',
        'staged': '(已暂存)',
        'untracked': '(未跟踪)',
        'modified': '(已修改)',
        'deleted': '(已删除)',
        'added': '(已添加)',
        'all agent edits': '(智能体的所有修改)',
        'agent edits': '(智能体修改)'
    };

    function getVersionControlUiTranslation(value) {
        const normalized = norm(value);
        if (!normalized) return null;
        const endsParen = normalized.charCodeAt(normalized.length - 1) === 41;
        if (!endsParen && !VC_UI_PREFIX_RE.test(normalized)) return null;

        if (!endsParen) {
            if (/^All changes since the branch point$/i.test(normalized)) {
                return "自分支点以来的所有更改";
            }

            let match = normalized.match(/^All changes since (\\S+)$/i);
            if (match) return "自 " + match[1] + " 以来的所有更改";

            match = normalized.match(/^Publish (\\S+) to origin$/i);
            if (match) return "将 " + match[1] + " 发布到 origin";

            match = normalized.match(/^Published\\s+(\\S+)\\s+to\\s+origin[.。]?$/i);
            if (match) return "已将 " + match[1] + " 发布到 origin";

            match = normalized.match(/^Push\\s+(\\d+)\\s+commits?\\s+to\\s+((?:↗\\s*)?\\S+)$/i);
            if (match) return "将 " + match[1] + " 个提交推送到 " + match[2];

            match = normalized.match(/^Pushed\\s+(\\d+)\\s+commits?\\s+to\\s+((?:↗\\s*)?\\S+)[.。]?$/i);
            if (match) return "已将 " + match[1] + " 个提交推送到 " + match[2];

            match = normalized.match(/^Pushed\\s+to\\s+((?:↗\\s*)?\\S+)[.。]?$/i);
            if (match) return "已推送到 " + match[1];

            match = normalized.match(/^Committed\\s+to\\s+((?:↗\\s*)?\\S+)[.。]?$/i);
            if (match) return "已提交到 " + match[1];

            match = normalized.match(/^Amended\\s+commit\\s+on\\s+((?:↗\\s*)?[^\\s.。]+)[.。]?$/i);
            if (match) return "已在 " + match[1] + " 上修补提交";

            const commitSummary = getCommitSummaryParts(normalized);
            if (commitSummary) {
                return "将 " + commitSummary.count + " 个文件的更改提交到 " + commitSummary.target;
            }
            return null;
        }

        const fileStatusMatch = normalized.match(/^(.+?)\\s*\\((uncommitted|unstaged|staged|untracked|modified|deleted|added|all agent edits|agent edits)\\)$/i);
        if (fileStatusMatch) {
            const rawPrefix = fileStatusMatch[1].trim();
            if (/^(?:git|npm|pnpm|yarn|bun|node|cargo|go|python|bash|sh|zsh)\\s/i.test(rawPrefix)) return null;
            if (/["'<>|?*]/.test(rawPrefix)) return null;
            if (/\\s-[a-zA-Z]/.test(rawPrefix)) return null;
            const isCategory = /^(?:All files|Added|Deleted|Modified|Untracked)$/i.test(rawPrefix);
            const hasExtension = /\\.[a-zA-Z0-9_-]{1,12}$/i.test(rawPrefix);
            const hasPathSep = /[\\/\\\\]/.test(rawPrefix);
            if (isCategory || hasExtension || hasPathSep) {
                const tag = fileStatusMatch[2].toLowerCase();
                if (VC_FILE_STATUS_TAG_MAP[tag]) {
                    const translatedPrefix = map.get(rawPrefix)
                        || lowerMap.get(rawPrefix.toLowerCase())
                        || rawPrefix;
                    return translatedPrefix + " " + VC_FILE_STATUS_TAG_MAP[tag];
                }
            }
        }
        return null;
    }

    const RELATIVE_TIME_PREFIX_RE = /^(?:just\\s+now$|Triggered\\s|已触发\\s|\\d)/i;
    function getRelativeTimeTranslation(value, node = null) {
        const normalized = norm(value);
        if (!normalized || !RELATIVE_TIME_PREFIX_RE.test(normalized)) return null;
        if (/^just\\s+now$/i.test(normalized)) {
            if (node && isContentBodyContainer(node) && !isMessageActionTimestamp(node)) return null;
            return "刚刚";
        }

        const triggeredMatch = normalized.match(/^(?:Triggered|已触发)\\s+(.+)$/i);
        if (triggeredMatch) {
            const inner = triggeredMatch[1].trim();
            if (/^(?:刚刚|\\d+\\s*(?:秒|分钟|小时|天|周|个月|年)前)$/.test(inner)) {
                return "已触发 " + inner;
            }
            const rel = getRelativeTimeTranslation(inner, node);
            if (rel) return "已触发 " + rel;
            if (/^\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}(?:\\s+\\d{1,2}:\\d{2}(?::\\d{2})?)?$/.test(inner) || /^\\d{1,2}:\\d{2}(?::\\d{2})?$/.test(inner)) {
                return "已触发 " + inner;
            }
            return null;
        }

        let match = normalized.match(/^(\\d+)\\s*(s|m|h|d|w|mo|yr|y)$/);
        if (match) {
            if (node && isContentBodyContainer(node) && !isMessageActionTimestamp(node)) {
                return null;
            }
            if (node && isUptimeDurationContext(node)) {
                const durationUnits = {
                    s: "秒",
                    m: "分钟",
                    h: "小时",
                    d: "天",
                    w: "周",
                    mo: "个月",
                    yr: "年",
                    y: "年"
                };
                return match[1] + " " + durationUnits[match[2]];
            }
            const compactUnits = {
                s: "秒前",
                m: "分钟前",
                h: "小时前",
                d: "天前",
                w: "周前",
                mo: "个月前",
                yr: "年前",
                y: "年前"
            };
            return match[1] + compactUnits[match[2]];
        }

        match = normalized.match(/^(\\d+)\\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mos|month|months|y|yr|yrs|year|years)\\s+ago$/i);
        if (!match) return null;
        if (node && isContentBodyContainer(node) && !isMessageActionTimestamp(node)) {
            return null;
        }

        const unit = match[2].toLowerCase();
        let translatedUnit = "";
        if (/^(?:s|sec)/.test(unit)) translatedUnit = "秒前";
        else if (/^(?:m$|min)/.test(unit)) translatedUnit = "分钟前";
        else if (/^(?:h|hr|hour)/.test(unit)) translatedUnit = "小时前";
        else if (/^(?:d|day)/.test(unit)) translatedUnit = "天前";
        else if (/^(?:w|wk|week)/.test(unit)) translatedUnit = "周前";
        else if (/^mo/.test(unit)) translatedUnit = "个月前";
        else if (/^(?:y|yr|year)/.test(unit)) translatedUnit = "年前";
        return translatedUnit ? match[1] + translatedUnit : null;
    }

    const ARTIFACT_MONTH_MAP = {
        jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
        jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
    };

    function getArtifactTimestampTranslation(value) {
        const normalized = norm(value);
        if (!normalized || normalized.charCodeAt(normalized.length - 1) !== 41) return null;
        let match = normalized.match(/^(.*?)\\s*\\((Today|Yesterday)\\s+(\\d{1,2}):(\\d{2})\\s+(AM|PM)\\)$/i);
        if (match) {
            const prefix = match[1].trim();
            const day = match[2].toLowerCase() === 'today' ? "今天" : "昨天";
            const period = match[5].toUpperCase() === 'AM' ? "上午" : "下午";
            const timestamp = "（" + day + " " + period + match[3] + ":" + match[4] + "）";
            return prefix ? prefix + " " + timestamp : timestamp;
        }

        match = normalized.match(/^(.*?)\\s*\\((Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+(\\d{1,2})(?:,\\s*(\\d{4}))?\\s+(\\d{1,2}):(\\d{2})\\s+(AM|PM)\\)$/i);
        if (!match) return null;

        const prefix = match[1].trim();
        const month = ARTIFACT_MONTH_MAP[match[2].toLowerCase()];
        const year = match[4] ? match[4] + "年" : "";
        const period = match[7].toUpperCase() === 'AM' ? "上午" : "下午";
        const timestamp = "（" + year + month + "月" + match[3] + "日 " + period + match[5] + ":" + match[6] + "）";
        return prefix ? prefix + " " + timestamp : timestamp;
    }

    const AUTOMATION_WEEKDAY_MAP = {
        monday: "星期一", mon: "星期一", mondays: "星期一",
        tuesday: "星期二", tue: "星期二", tues: "星期二", tuesdays: "星期二",
        wednesday: "星期三", wed: "星期三", wednesdays: "星期三",
        thursday: "星期四", thu: "星期四", thur: "星期四", thurs: "星期四", thursdays: "星期四",
        friday: "星期五", fri: "星期五", fridays: "星期五",
        saturday: "星期六", sat: "星期六", saturdays: "星期六",
        sunday: "星期日", sun: "星期日", sundays: "星期日"
    };
    const AUTOMATION_MONTH_MAP = {
        january: 1, jan: 1,
        february: 2, feb: 2,
        march: 3, mar: 3,
        april: 4, apr: 4,
        may: 5,
        june: 6, jun: 6,
        july: 7, jul: 7,
        august: 8, aug: 8,
        september: 9, sep: 9, sept: 9,
        october: 10, oct: 10,
        november: 11, nov: 11,
        december: 12, dec: 12
    };
    const AUTOMATION_DAY_WORD_MAP = { today: "今天", tomorrow: "明天", yesterday: "昨天" };
    const AUTOMATION_SINGLE_UNIT_MAP = { minute: "每分钟", hour: "每小时", day: "每天", week: "每周", month: "每月" };
    const AUTOMATION_FREQ_MAP = {
        daily: "每天", weekly: "每周", monthly: "每月",
        "每天": "每天", "每周": "每周", "每月": "每月"
    };
    const AUTOMATION_DAY_MAP = {
        monday: "星期一", tuesday: "星期二", wednesday: "星期三",
        thursday: "星期四", friday: "星期五", saturday: "星期六", sunday: "星期日"
    };
    const AUTOMATION_MONTH_NAME_PATTERN = "January|Jan|February|Feb|March|Mar|April|Apr|May|June|Jun|July|Jul|August|Aug|September|Sep|Sept|October|Oct|November|Nov|December|Dec";
    const AUTOMATION_MONTH_TIME_RE = new RegExp("^(" + AUTOMATION_MONTH_NAME_PATTERN + ")\\\\.?\\\\s+(\\\\d{1,2})(?:st|nd|rd|th)?,?\\\\s+(\\\\d{1,2}:\\\\d{2}\\\\s*(?:AM|PM))$", "i");
    const AUTOMATION_MONTH_DAY_RE = new RegExp("^(" + AUTOMATION_MONTH_NAME_PATTERN + ")\\\\.?\\\\s+(\\\\d{1,2})(?:st|nd|rd|th)?$", "i");
    const AUTOMATION_NEXT_RUN_MONTH_RE = new RegExp("^(?:Next\\\\s+run|下次运行[：:])\\\\s*(?:on\\\\s+)?(" + AUTOMATION_MONTH_NAME_PATTERN + ")\\\\.?\\\\s+(\\\\d{1,2})(?:st|nd|rd|th)?(?:,\\\\s*\\\\d{4})?\\\\s+(?:around|at|在)\\\\s+(.+)$", "i");
    const AUTOMATION_LAST_RUN_MONTH_RE = new RegExp("^(?:Last\\\\s+run|上次运行[：:])\\\\s*(?:on\\\\s+)?(" + AUTOMATION_MONTH_NAME_PATTERN + ")\\\\.?\\\\s+(\\\\d{1,2})(?:st|nd|rd|th)?(?:,\\\\s*\\\\d{4})?\\\\s+(?:around|at|在)\\\\s+(.+)$", "i");
    const AUTOMATION_SCHEDULE_PREFIX_RE = /^(?:Next|Last|Today|Tomorrow|Yesterday|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|Every|Monthly|Daily|Weekly|Weekdays|Weekends|下次运行|上次运行|每)/i;

    function getAutomationScheduleTranslation(value, node = null) {
        const normalized = norm(value);
        if (!normalized || !AUTOMATION_SCHEDULE_PREFIX_RE.test(normalized)) return null;
        if (/^Next\\s+run$/i.test(normalized)) return "下次运行";
        if (/^Last\\s+run$/i.test(normalized)) return "上次运行";

        let match = normalized.match(/^(Today|Tomorrow|Yesterday)\\s+(\\d{1,2}:\\d{2}\\s*(?:AM|PM)(?:\\s+(?:GMT|UTC)[+-]?\\d{0,2}(?::\\d{2})?)?)$/i);
        if (match) {
            const dayWord = AUTOMATION_DAY_WORD_MAP[match[1].toLowerCase()];
            return dayWord + " " + match[2];
        }
        match = normalized.match(/^(Monday|Mon|Tuesday|Tue|Tues|Wednesday|Wed|Thursday|Thu|Thur|Thurs|Friday|Fri|Saturday|Sat|Sunday|Sun)\\.?,?\\s+(\\d{1,2}:\\d{2}\\s*(?:AM|PM)(?:\\s+(?:GMT|UTC)[+-]?\\d{0,2}(?::\\d{2})?)?)$/i);
        if (match) {
            return AUTOMATION_WEEKDAY_MAP[match[1].toLowerCase()] + " " + match[2];
        }
        match = normalized.match(AUTOMATION_MONTH_TIME_RE);
        if (match) {
            return AUTOMATION_MONTH_MAP[match[1].toLowerCase()] + "月" + match[2] + "日 " + match[3];
        }
        match = normalized.match(AUTOMATION_MONTH_DAY_RE);
        if (match && (!node || !isContentBodyContainer(node))) {
            return AUTOMATION_MONTH_MAP[match[1].toLowerCase()] + "月" + match[2] + "日";
        }

        match = normalized.match(/^Next\\s+run\\s+today\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "下次运行：今天约 " + match[1];
        match = normalized.match(/^Next\\s+run\\s+tomorrow\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "下次运行：明天约 " + match[1];
        match = normalized.match(/^(?:Next\\s+run|下次运行[：:])\\s*(?:on\\s+)?(Monday|Mon|Tuesday|Tue|Tues|Wednesday|Wed|Thursday|Thu|Thur|Thurs|Friday|Fri|Saturday|Sat|Sunday|Sun)\\.?\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "下次运行：" + AUTOMATION_WEEKDAY_MAP[match[1].toLowerCase()] + "约 " + match[2];
        match = normalized.match(AUTOMATION_NEXT_RUN_MONTH_RE);
        if (match) {
            return "下次运行：" + AUTOMATION_MONTH_MAP[match[1].toLowerCase()] + "月" + match[2] + "日约 " + match[3];
        }
        match = normalized.match(/^Next\\s+run\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "下次运行：约 " + match[1];
        match = normalized.match(/^Next\\s+run\\s+(.+)$/i);
        if (match) return "下次运行：" + match[1];

        match = normalized.match(/^Last\\s+run\\s+(?:today\\s+around|today\\s+at)\\s+(.+)$/i);
        if (match) return "上次运行：今天约 " + match[1];
        match = normalized.match(/^(?:Last\\s+run|上次运行[：:])\\s*(?:on\\s+)?(Monday|Mon|Tuesday|Tue|Tues|Wednesday|Wed|Thursday|Thu|Thur|Thurs|Friday|Fri|Saturday|Sat|Sunday|Sun)\\.?\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "上次运行：" + AUTOMATION_WEEKDAY_MAP[match[1].toLowerCase()] + "约 " + match[2];
        match = normalized.match(AUTOMATION_LAST_RUN_MONTH_RE);
        if (match) {
            return "上次运行：" + AUTOMATION_MONTH_MAP[match[1].toLowerCase()] + "月" + match[2] + "日约 " + match[3];
        }
        match = normalized.match(/^Last\\s+run\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "上次运行：约 " + match[1];
        match = normalized.match(/^Last\\s+run\\s+(.+)$/i);
        if (match) return "上次运行：" + match[1];

        match = normalized.match(/^Every\\s+(\\d+)\\s+(minutes?|mins?|hours?|hrs?|days?|weeks?|months?)(?:\\s+(?:around|at|在)\\s+(.+))?$/i);
        if (match) {
            const unitLower = match[2].toLowerCase();
            let unitZh = "";
            if (unitLower.startsWith("min")) unitZh = "分钟";
            else if (unitLower.startsWith("hour") || unitLower.startsWith("hr")) unitZh = "小时";
            else if (unitLower.startsWith("day")) unitZh = "天";
            else if (unitLower.startsWith("week")) unitZh = "周";
            else if (unitLower.startsWith("month")) unitZh = "个月";
            return "每 " + match[1] + " " + unitZh + (match[3] ? "在 " + match[3] : "");
        }
        match = normalized.match(/^Every\\s+(minute|hour|day|week|month)$/i);
        if (match) {
            return AUTOMATION_SINGLE_UNIT_MAP[match[1].toLowerCase()];
        }

        match = normalized.match(/^(?:Monthly|每月)\\s+on\\s+the\\s+([1-9]|[12]\\d|3[01])(?:st|nd|rd|th)\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            return "每月 " + match[1] + " 日在 " + match[2];
        }
        match = normalized.match(/^(?:Monthly|每月)\\s+on\\s+the\\s+last\\s+day\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            return "每月最后一天在 " + match[1];
        }
        match = normalized.match(/^(?:Monthly|每月)\\s+on\\s+the\\s+([1-9]|[12]\\d|3[01])(?:st|nd|rd|th)$/i);
        if (match) {
            return "每月 " + match[1] + " 日";
        }
        match = normalized.match(/^(?:Monthly|每月)\\s+on\\s+the\\s+last\\s+day$/i);
        if (match) {
            return "每月最后一天";
        }

        match = normalized.match(/^((?:(?:Mondays?|Mon|Tuesdays?|Tue|Tues|Wednesdays?|Wed|Thursdays?|Thu|Thur|Thurs|Fridays?|Fri|Saturdays?|Sat|Sundays?|Sun)\\.?(?:\\s*,\\s*|\\s+and\\s+|\\s*&\\s*))+(?:Mondays?|Mon|Tuesdays?|Tue|Tues|Wednesdays?|Wed|Thursdays?|Thu|Thur|Thurs|Fridays?|Fri|Saturdays?|Sat|Sundays?|Sun)\\.?)\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            const days = match[1].split(/\\s*(?:,|\\band\\b|&)\\s*/i).map(d => AUTOMATION_WEEKDAY_MAP[d.replace(/\\.$/, '').toLowerCase()] || d).join("、");
            return "每周" + days + "在 " + match[2];
        }
        match = normalized.match(/^(Mondays|Tuesdays|Wednesdays|Thursdays|Fridays|Saturdays|Sundays)\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            return "每周" + AUTOMATION_WEEKDAY_MAP[match[1].toLowerCase()] + "在 " + match[2];
        }
        match = normalized.match(/^Every\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            return "每周" + AUTOMATION_WEEKDAY_MAP[match[1].toLowerCase()] + "在 " + match[2];
        }
        match = normalized.match(/^(?:Every\\s+day|Everyday)\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "每天在 " + match[1];
        match = normalized.match(/^Weekdays\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "每个工作日在 " + match[1];
        match = normalized.match(/^Weekends\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) return "每周末在 " + match[1];

        match = normalized.match(/^(Daily|Weekly|Monthly|每[天周月])\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            const freq = AUTOMATION_FREQ_MAP[match[1].toLowerCase()] || match[1];
            return freq + "在 " + match[2];
        }
        match = normalized.match(/^Weekly\\s+on\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\\s+(?:around|at|在)\\s+(.+)$/i);
        if (match) {
            return "每周" + (AUTOMATION_DAY_MAP[match[1].toLowerCase()] || match[1]) + "在 " + match[2];
        }
        match = normalized.match(/^(Daily|Weekly|Monthly)\\s+(?:around|at)$/i);
        if (match) {
            return AUTOMATION_FREQ_MAP[match[1].toLowerCase()] + "在";
        }
        match = normalized.match(/^Weekly\\s+on\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\\s+(?:around|at)$/i);
        if (match) {
            return "每周" + (AUTOMATION_DAY_MAP[match[1].toLowerCase()] || match[1]) + "在";
        }
        return null;
    }

    const COMPACT_COUNT_PREFIX_RE = /^(?:\\d|\\+|[（(]|Comments?|评论|Side\\s+Questions?|侧边提问|View\\s|See\\s|显示|查看|Send\\s|全部发送|发送全部|Show\\s|Hide\\s+non-admin|Reset\\s*[（(]|Add\\s*[（(]|Generation\\s+Steps|Handler\\s*#|Stop\\s+\\d|Context\\s+window|Use\\s+\\d|Import\\s+cookies|Remove\\s+context|Changes\\s+take)/i;
    function getCompactCountLabelTranslation(value) {
        const normalized = norm(value);
        if (!normalized || !COMPACT_COUNT_PREFIX_RE.test(normalized)) return null;
        let match = normalized.match(/^(\\d+)\\s*(?:results?|个结果s?)$/i);
        if (match) return match[1] + " 个结果";

        match = normalized.match(/^(?:Comments?|评论)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "评论（" + match[1] + "）";

        match = normalized.match(/^(\\d+)\\s*(?:Comments?|条评论)$/i);
        if (match) return match[1] + " 条评论";

        match = normalized.match(/^(\\d+)\\s*(?:tools?|个工具)$/i);
        if (match) return match[1] + " 个工具";

        match = normalized.match(/^(\\d+)\\s+on for this conversation$/i);
        if (match) return match[1] + " 个已为此会话开启";

        match = normalized.match(/^(?:Side Questions?|侧边提问)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "侧边提问（" + match[1] + "）";

        match = normalized.match(/^(\\d+)\\s+(?:Side\\s+Questions?|个?侧边提问)(?:\\s*([>v›❯〉→∨˅⌄▼▽⋁↓]))?$/i);
        if (match) return match[1] + " 个侧边提问" + (match[2] ? " " + match[2] : "");

        match = normalized.match(/^View\\s+(\\d+)\\s+side\\s+questions?$/i);
        if (match) return "查看 " + match[1] + " 个侧边提问";

        match = normalized.match(/^[（(]\\s*(\\d+)\\s*(?:subagents?|个?\\s*子智能体s?)\\s*[)）]$/i);
        if (match) return "（" + match[1] + " 个子智能体）";

        match = normalized.match(/^(?:See all|显示全部|查看全部)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "显示全部 (" + match[1] + ")";

        match = normalized.match(/^(?:Send all|全部发送|发送全部)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "全部发送 (" + match[1] + ")";

        match = normalized.match(/^See\\s+(\\d+)\\s+more\\s+plugins$/i);
        if (match) return "查看另外 " + match[1] + " 个插件";

        match = normalized.match(/^See\\s+(\\d+)\\s+more$/i);
        if (match) return "查看另外 " + match[1] + " 项";

        match = normalized.match(/^(\\d+)\\s+accounts$/i);
        if (match) return match[1] + " 个账号";

        match = normalized.match(/^(?:Show\\s+submitted|显示已提交)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "显示已提交 (" + match[1] + ")";

        match = normalized.match(/^(?:Show\\s+more|显示更多)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "显示更多 (" + match[1] + ")";

        match = normalized.match(/^(?:Show\\s+all|显示全部)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "显示全部 (" + match[1] + ")";

        match = normalized.match(/^Hide\\s+non-admin\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "隐藏非管理员 (" + match[1] + ")";

        match = normalized.match(/^Reset\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "重置 (" + match[1] + ")";

        match = normalized.match(/^Add\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "添加 (" + match[1] + ")";

        match = normalized.match(/^Generation\\s+Steps\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
        if (match) return "生成步骤 (" + match[1] + ")";

        match = normalized.match(/^Handler\\s*#\\s*(\\d+)$/i);
        if (match) return "处理程序 #" + match[1];

        match = normalized.match(/^Stop\\s+(\\d+)\\s+selected$/i);
        if (match) return "停止已选中的 " + match[1] + " 项";

        match = normalized.match(/^(\\d+)\\s+banked\\s+resets?$/i);
        if (match) return match[1] + " 次储备重置";

        match = normalized.match(/^(\\d+)\\s+tools?\\s+enabled$/i);
        if (match) return "已启用 " + match[1] + " 个工具";

        match = normalized.match(/^(\\d+)\\s+tools?\\s+disabled$/i);
        if (match) return "已禁用 " + match[1] + " 个工具";

        match = normalized.match(/^(\\d+)\\s+sites?$/i);
        if (match) return match[1] + " 个网站";

        match = normalized.match(/^(\\d+)\\s+cookies?\\s+for\\s+(.{1,100})$/i);
        if (match) return match[2] + " 的 " + match[1] + " 个 Cookie";

        match = normalized.match(/^(\\+)?\\s*(\\d+)\\s+more\\s+lines?$/i);
        if (match) return (match[1] ? match[1] : "") + match[2] + " 行代码";

        match = normalized.match(/^(\\d+)\\s+hidden\\s+hosts?$/i);
        if (match) return match[1] + " 个已隐藏主机";

        match = normalized.match(/^(\\d+(?:\\.\\d+)?%)\\s+left$/i);
        if (match) return match[1] + " 剩余";

        // 2.38.0 原生上下文与配额指示器、储备重置及浏览器导入动态文案
        match = normalized.match(/^(\\d+(?:\\.\\d+)?)%\\s+used$/i);
        if (match) return "已用 " + match[1] + "%";

        match = normalized.match(/^(\\d+(?:\\.\\d+)?[KM]?)\\s+of\\s+(\\d+(?:\\.\\d+)?[KM]?)\\s+tokens$/i);
        if (match) return match[1] + " / " + match[2] + " tokens";

        match = normalized.match(/^Context\\s+window\\s+about\\s+(\\d+)%\\s+full,\\s+compacted\\s+since\\s+the\\s+last\\s+response$/i);
        if (match) return "上下文窗口已用约 " + match[1] + "%（自上次回复后已压缩）";

        match = normalized.match(/^Context\\s+window\\s+(\\d+)%\\s+full$/i);
        if (match) return "上下文窗口已用 " + match[1] + "%";

        match = normalized.match(/^(\\d+)%\\s+of\\s+the\\s+context\\s+window\\s+used$/i);
        if (match) return "已使用 " + match[1] + "% 的上下文窗口";

        match = normalized.match(/^(\\d+)\\s+available$/i);
        if (match) return "可用 " + match[1] + " 次";

        match = normalized.match(/^Use\\s+(\\d+)\\s+banked\\s+resets?\\?$/i);
        if (match) return "使用 " + match[1] + " 次储备重置？";

        match = normalized.match(/^Import\\s+cookies\\s+from\\s+Chrome\\s*\\(([^)]{1,80})\\)$/i);
        if (match) return "从 Chrome 导入 Cookie (" + match[1] + ")";

        match = normalized.match(/^Remove\\s+context\\s+from\\s+(.{1,120})$/i);
        if (match) return "移除来自 " + match[1] + " 的上下文";

        match = normalized.match(/^Changes\\s+take\\s+effect\\s+after\\s+restarting\\s+(.{1,60}?)\\.?$/i);
        if (match) return "更改将在重启 " + match[1] + " 后生效。";
        return null;
    }

    function getLiveStatusTranslation(value) {
        if (!value) return null;
        const normalized = norm(value).replace(/[\\u200B-\\u200D\\uFEFF]/g, '');
        if (/^Working(?:\\s*\\.){1,3}$/i.test(normalized) || /^Working\\s*…$/i.test(normalized) || /^(?:处理中|工作中)(?:(?:\\s*\\.)|(?:\\s*…))+$/i.test(normalized)) {
            return "工作中...";
        }
        if (/^Working$/i.test(normalized)) {
            return "工作中";
        }
        if (/^Compacting(?:\\s*\\.){1,3}$/i.test(normalized) || /^Compacting\\s*…$/i.test(normalized) || /^(?:压缩中|正在压缩)(?:(?:\\s*\\.)|(?:\\s*…))+$/i.test(normalized)) {
            return "正在压缩...";
        }
        if (/^Compacting$/i.test(normalized)) {
            return "正在压缩";
        }
        return null;
    }

    function getWorkingStatusTranslation(value) {
        return getLiveStatusTranslation(value);
    }

    function getExecutionTimingTranslation(value) {
        if (!value) return null;
        const valNorm = norm(value);
        const durationMatch = valNorm.match(/^(Worked for|Stopped after)\\s+([\\d\\w\\s,.]+?)(?:\\s*[>›])?\\s*$/i);
        if (!durationMatch) return null;

        const action = durationMatch[1].toLowerCase();
        let actionStr = "工作了 ";
        if (action === "stopped after") actionStr = "在 ";

        let durationStr = durationMatch[2]
            .replace(/(\\d+)\\s*d(?:ays?)?/gi, (m, n) => n + " 天 ")
            .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
            .replace(/([\\d\\.]+)\\s*ms/gi, (m, n) => n + " 毫秒 ")
            .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
            .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒 ")
            .replace(/,/g, "")
            .replace(/\\s+/g, " ")
            .trim();

        if (action === "stopped after") {
            return "在 " + durationStr + " 后停止";
        } else {
            return actionStr + durationStr;
        }
    }

    function getSearchingStatusTranslation(value) {
        if (!value) return null;
        const normalized = norm(value).replace(/[\\u200B-\\u200D\\uFEFF]/g, '');
        if (/^Searching(?:\\s*\\.){1,3}$/i.test(normalized) || /^Searching\\s*…$/i.test(normalized) || /^Searching\\s*\\.{3,}$/i.test(normalized) || /^Searching$/i.test(normalized)) {
            return "正在搜索...";
        }
        if (/^No\\s+suggestions(?:\\.|\\b)/i.test(normalized)) {
            return "无建议";
        }
        return null;
    }

    function getQuotaDurationTranslation(value) {
        const normalized = norm(value);
        if (/^less than a minute$/i.test(normalized)) return "不到 1 分钟";

        const parts = normalized.split(/\\s*,\\s*/);
        if (parts.length < 1 || parts.length > 2) return null;
        const translated = [];
        for (const part of parts) {
            const match = part.match(/^(\\d+)\\s+(days?|hours?|minutes?)$/i);
            if (!match) return null;
            const unit = /^day/i.test(match[2]) ? "天" : /^hour/i.test(match[2]) ? "小时" : "分钟";
            translated.push(match[1] + " " + unit);
        }
        return translated.join(" ");
    }

    function getQuotaNoticeTranslation(value) {
        const normalized = norm(value);
        if (!normalized || (!normalized.includes('weekly limit') && !normalized.includes('每周配额限制') && !/weekly limit/i.test(normalized))) {
            return null;
        }
        let match = normalized.match(/^You have hit your weekly limit, it refreshes in (.+?)\\. If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier\\.?$/i);
        if (match) {
            const duration = getQuotaDurationTranslation(match[1]);
            if (duration) {
                return "您已达到每周配额限制，将在 " + duration + "后刷新。如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度，或升级到更高等级的套餐";
            }
        }

        match = normalized.match(/^You have hit your weekly limit, the 5-hour limit does not currently apply\\. Your weekly limit will fully refresh in (.+?)\\.?$/i);
        if (match) {
            const duration = getQuotaDurationTranslation(match[1]);
            if (duration) {
                return "您已达到每周配额限制，因此当前不适用 5 小时配额限制。您的每周配额将在 " + duration + "后完全刷新";
            }
        }

        match = normalized.match(/^您已达到每周配额限制，将在 (.+?)后刷新。如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度，或升级到更高等级的套餐。?$/);
        if (match) {
            const duration = getQuotaDurationTranslation(match[1]);
            if (duration) {
                return "您已达到每周配额限制，将在 " + duration + "后刷新。如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度，或升级到更高等级的套餐";
            }
        }

        match = normalized.match(/^您已达到每周配额限制，因此当前不适用 5 小时配额限制。您的每周配额将在 (.+?)后完全刷新。?$/);
        if (match) {
            const duration = getQuotaDurationTranslation(match[1]);
            if (duration) {
                return "您已达到每周配额限制，因此当前不适用 5 小时配额限制。您的每周配额将在 " + duration + "后完全刷新";
            }
        }
        return null;
    }

    function getBoundedTextContent(element, maxNodes = 32, maxLen = 1600) {
        if (!element) return null;
        let out = '';
        let count = 0;
        const visit = (n) => {
            if (++count > maxNodes) return false;
            if (n.nodeType === Node.TEXT_NODE) {
                out += n.nodeValue || '';
                return out.length <= maxLen;
            }
            const ch = n.childNodes;
            if (ch) {
                for (let i = 0; i < ch.length; i++) {
                    if (!visit(ch[i])) return false;
                }
            }
            return true;
        };
        return visit(element) ? out : null;
    }

    const SKILL_PATH_REGEX = /(?:^|[\\\\s])(?:\\\\.{2,3})?[^\\\\s]+[\\\\/\\\\]skills[\\\\/\\\\][^\\\\s]+/i;

    function hasElementSkillPath(el) {
        let entry = skillContextCache.get(el);
        const childCount = el.childNodes ? el.childNodes.length : 0;
        const firstVal = el.firstChild && el.firstChild.nodeType === Node.TEXT_NODE ? el.firstChild.nodeValue : '';
        if (entry && entry.childCount === childCount && entry.firstVal === firstVal) {
            return entry.result;
        }
        const text = getBoundedTextContent(el, 16, 400);
        const result = text === null
            ? null
            : ((text.includes('skills') || text.includes('Skills')) && SKILL_PATH_REGEX.test(text));
        skillContextCache.set(el, { childCount, firstVal, result });
        return result;
    }

    function isInSkillItemContext(node) {
        if (!node || node.nodeType !== Node.TEXT_NODE) return false;
        const val = norm(node.nodeValue);
        if (!val || val.length > 40 || /[,.?!:，。？！：]/.test(val)) return false;
        let current = node.parentElement;
        for (let depth = 0; current && depth < 4; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.children && current.children.length > 6) break;
            const res = hasElementSkillPath(current);
            if (res === null) break;
            if (res === true) return true;
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    function isToolGroupHeaderElement(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        const cacheKey = getCacheEpochKey();
        const cached = toolGroupHeaderCache.get(el);
        if (cached === cacheKey) return true;
        if (cached === -cacheKey) return false;

        const tid = el.getAttribute ? el.getAttribute('data-testid') : null;
        if (tid === 'tool-group-collapsible' || tid === 'progress-updates-collapsible') {
            toolGroupHeaderCache.set(el, cacheKey);
            return true;
        }
        if (
            tid === 'agent-response' ||
            tid === 'conversation-view' ||
            tid === 'agent-input-box' ||
            (el.hasAttribute && el.hasAttribute('data-step-list')) ||
            (el.children && el.children.length > 8)
        ) {
            toolGroupHeaderCache.set(el, -cacheKey);
            return false;
        }
        // 按层 BFS 浅扫（上限 32 节点），跳过 SVG 图标路径与自有注入节点，避免被右侧 SVG 饿死或误扫整棵长对话树
        let visited = 0;
        const queue = [el];
        for (let qi = 0; qi < queue.length && visited < 32; qi++) {
            const cur = queue[qi];
            const ch = cur.children;
            if (!ch) continue;
            for (let i = 0; i < ch.length; i++) {
                const c = ch[i];
                const cTag = c.tagName ? c.tagName.toUpperCase() : '';
                if (cTag === 'SVG' || isKupaDeskOwnElement(c)) continue;
                visited++;
                if (visited > 32) {
                    toolGroupHeaderCache.set(el, -cacheKey);
                    return false;
                }
                const cTid = c.getAttribute ? c.getAttribute('data-testid') : null;
                if (cTid === 'tool-group-collapsible' || cTid === 'progress-updates-collapsible') {
                    toolGroupHeaderCache.set(el, cacheKey);
                    return true;
                }
                if (c.children && c.children.length > 0 && c.children.length <= 8) {
                    queue.push(c);
                }
            }
        }
        toolGroupHeaderCache.set(el, -cacheKey);
        return false;
    }

    const TOOL_ACTIVITY_TEST_IDS = new Set([
        'tool-group-collapsible',
        'progress-updates-collapsible',
        'run-command-step',
        'view-file-step',
        'mcp-tool-step',
        'browser-subagent-step',
        'agent-loading',
    ]);
    const TOOL_SCAN_LEAF_SKIP_TAGS = new Set([
        'SVG', 'PATH', 'CODE', 'PRE', 'P', 'SPAN', 'STRONG', 'EM', 'B', 'I', 'A', 'BR', 'HR',
    ]);

    function isOwnToolActivityNode(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        const tid = el.getAttribute ? el.getAttribute('data-testid') : null;
        if (tid && TOOL_ACTIVITY_TEST_IDS.has(tid)) return true;
        if (el.hasAttribute && el.hasAttribute('data-step-rows')) return true;
        if (el.classList && el.classList.contains('shimmer-text-content')) return true;
        return false;
    }

    function containsToolActivityNode(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        if (isOwnToolActivityNode(el)) return true;
        if (el.previousElementSibling && isToolGroupHeaderElement(el.previousElementSibling)) {
            return true;
        }
        // 有界 BFS 跳过纯正文/代码/SVG 叶子节点，避免对数百段思考正文执行无界 9 选择器 querySelector
        let visited = 0;
        const queue = [el];
        for (let qi = 0; qi < queue.length && visited < 96; qi++) {
            const cur = queue[qi];
            const ch = cur.children;
            if (!ch) continue;
            for (let i = 0; i < ch.length; i++) {
                const c = ch[i];
                if (isKupaDeskOwnElement(c)) continue;
                if (isOwnToolActivityNode(c)) return true;
                const cTag = c.tagName ? c.tagName.toUpperCase() : '';
                if (TOOL_SCAN_LEAF_SKIP_TAGS.has(cTag)) continue;
                visited++;
                if (visited > 96) return false;
                if (c.children && c.children.length > 0) {
                    queue.push(c);
                }
            }
        }
        return false;
    }

    function isKupaDeskOwnElement(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE || !el.getAttribute) return false;
        if (el.hasAttributes && !el.hasAttributes()) return false;
        return (
            el.getAttribute('data-kupa-own') === '1' ||
            el.getAttribute('data-kd-thought-ctrl') === '1' ||
            el.getAttribute('data-kd-thought-trans') === '1' ||
            el.getAttribute('data-kd-thought-menu') === '1' ||
            el.getAttribute('data-kupa-pf-bar') === '1'
        );
    }

    function hasOnlyThoughtHeaderAndBody(parent) {
        if (!parent || !parent.children) return false;
        let nonOwnCount = 0;
        for (const ch of parent.children) {
            if (!isKupaDeskOwnElement(ch)) nonOwnCount++;
            if (nonOwnCount > 2) return false;
        }
        return nonOwnCount === 2;
    }

    function applyThoughtHardBlock(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
        const alreadySkipped = el.getAttribute(SKIP_TRANSLATION_ATTR) === 'true';
        const prevCached = blockedZoneCache.get(el);
        if (!alreadySkipped) {
            el.setAttribute(SKIP_TRANSLATION_ATTR, 'true');
        }
        blockedZoneCache.set(el, -1);
        // 冷挂载前向遍历时 next 子孙尚未入缓存，零版本失效；运行期动态标硬阻断或目标已有非 -1 缓存时必须递增版本防子孙脏读
        if (prevCached !== -1 && (prevCached !== undefined || (!inInitialTreeWalk && !alreadySkipped && el.children && el.children.length > 0))) {
            blockedCacheVersion++;
        }
    }

    function tryMarkThoughtBodySibling(headerEl) {
        if (!headerEl || !headerEl.parentElement) return false;
        const parent = headerEl.parentElement;
        const next = headerEl.nextElementSibling;
        if (next && !isKupaDeskOwnElement(next) && hasOnlyThoughtHeaderAndBody(parent) && headerEl === parent.firstElementChild) {
            const nextTag = next.tagName ? next.tagName.toUpperCase() : '';
            if ((nextTag === 'DIV' || nextTag === 'SECTION') && !containsToolActivityNode(next)) {
                if (headerEl.getAttribute('data-ag-thought-header') !== 'true') {
                    headerEl.setAttribute('data-ag-thought-header', 'true');
                }
                applyThoughtHardBlock(next);
                return true;
            }
        }
        return false;
    }

    function markThoughtContentSibling(node) {
        if (!node) return;
        try {
            let curr = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
            for (let depth = 0; depth < 4 && curr; depth++) {
                if (curr === document.body || curr === document.documentElement) break;
                const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
                if (tag === 'DETAILS') {
                    for (const child of curr.children) {
                        if (child.tagName !== 'SUMMARY' && !containsToolActivityNode(child)) {
                            applyThoughtHardBlock(child);
                        }
                    }
                    return;
                }
                if (depth === 0 || tag === 'SPAN' || tag === 'BUTTON' || tag === 'SUMMARY') {
                    if (curr.getAttribute('data-ag-thought-header') !== 'true') {
                        curr.setAttribute('data-ag-thought-header', 'true');
                    }
                }
                const next = curr.nextElementSibling;
                const prev = curr.previousElementSibling;
                if ((next && next.tagName && next.tagName.toUpperCase() === 'SVG') ||
                    (prev && prev.tagName && prev.tagName.toUpperCase() === 'SVG')) {
                    if (curr.parentElement && curr.parentElement !== document.body) {
                        if (curr.parentElement.getAttribute('data-ag-thought-header') !== 'true') {
                            curr.parentElement.setAttribute('data-ag-thought-header', 'true');
                        }
                        if (tryMarkThoughtBodySibling(curr.parentElement)) {
                            return;
                        }
                    }
                }
                if (tryMarkThoughtBodySibling(curr)) {
                    return;
                }
                curr = curr.parentElement;
            }
        } catch (e) {}
    }

    function isIsolatedUiControlLabel(node, word, originalVal) {
        if (!node) return false;
        if (!/^[a-zA-Z]+$/.test(word)) return true;
        if (typeof originalVal === 'string' && originalVal.trim() !== word) return false;

        let curr = node.parentElement;
        if (word === 'Previous' || word === 'Next') {
            for (let depth = 0; curr && depth < 4; depth++) {
                const testId = curr.getAttribute ? curr.getAttribute('data-testid') : null;
                if (testId === 'user-input-step' || testId === 'agent-message' || testId === 'agent-response') return false;
                const cls = curr.className;
                if (typeof cls === 'string' && /(?:prose|markdown)/i.test(cls)) return false;
                const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
                if (tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE' || tag === 'CODE' || tag === 'ARTICLE') return false;
                curr = curr.parentElement;
            }
            return true;
        }

        for (let depth = 0; curr && depth < 4; depth++) {
            const testId = curr.getAttribute ? curr.getAttribute('data-testid') : null;
            if (testId === 'user-input-step' || testId === 'agent-message' || testId === 'agent-response') {
                return false;
            }
            const cls = curr.className;
            if (typeof cls === 'string' && cls.length > 0) {
                if (/(?:prose|markdown)/i.test(cls)) {
                    return false;
                }
                if (/(?:badge|pill|tag|chip|status|rounded|border|cursor-pointer)/i.test(cls)) {
                    return true;
                }
            }
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE' || tag === 'CODE' || tag === 'ARTICLE') {
                return false;
            }
            if (tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'OPTION' || tag === 'LABEL' || tag === 'TH') {
                return true;
            }
            const role = curr.getAttribute ? curr.getAttribute('role') : null;
            if (role === 'button' || role === 'tab' || role === 'menuitem' || role === 'menuitemradio' || role === 'menuitemcheckbox' || role === 'menu' || role === 'tooltip' || role === 'switch' || role === 'option') {
                return true;
            }
            if (depth === 0 && curr.childNodes && curr.childNodes.length > 3) {
                return false;
            }
            curr = curr.parentElement;
        }
        return true;
    }

    function isContentBodyContainer(node) {
        if (!node) return false;
        const startEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (!startEl) return false;
        const cacheKey = getCacheEpochKey();
        const cached = contentBodyCache.get(startEl);
        if (cached === cacheKey) return true;
        if (cached === -cacheKey) return false;

        let curr = startEl;
        let result = false;
        for (let depth = 0; curr && depth < 6; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const cls = curr.className;
            if (typeof cls === 'string' && /(?:prose|markdown)/i.test(cls)) {
                result = true;
                break;
            }
            const testId = curr.getAttribute ? curr.getAttribute('data-testid') : null;
            if (testId === 'user-input-step' || testId === 'agent-message' || testId === 'agent-response') {
                result = true;
                break;
            }
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE' || tag === 'CODE' || tag === 'ARTICLE') {
                result = true;
                break;
            }
            curr = curr.parentElement;
        }
        contentBodyCache.set(startEl, result ? cacheKey : -cacheKey);
        return result;
    }

    function isProseOrAgentMessage(node) {
        if (!node) return false;
        let curr = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; curr && depth < 6; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const cls = curr.className;
            if (typeof cls === 'string' && /(?:prose|markdown)/i.test(cls)) {
                return true;
            }
            const testId = curr.getAttribute ? curr.getAttribute('data-testid') : null;
            if (testId === 'user-input-step' || testId === 'agent-message' || testId === 'agent-response') {
                return true;
            }
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE' || tag === 'CODE' || tag === 'ARTICLE') {
                return true;
            }
            curr = curr.parentElement;
        }
        return false;
    }

    function isUptimeDurationContext(node) {
        if (!node) return false;
        let curr = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; curr && depth < 3; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const prev = curr.previousElementSibling;
            if (prev) {
                const prevText = getBoundedTextContent(prev, 8, 80);
                if (prevText && /(?:运行时长|Uptime|时长|Duration)/i.test(prevText)) return true;
            }
            const parent = curr.parentElement;
            if (parent) {
                const text = getBoundedTextContent(parent, 12, 120);
                if (text && /(?:运行时长|Uptime)/i.test(text) && text.length < 80) return true;
            }
            curr = curr.parentElement;
        }
        return false;
    }

    const PROSE_CONTROL_ROLES = new Set(['button', 'menuitem', 'tab', 'switch']);
    const PROSE_CONTROL_SELECTOR = 'button, summary, [role="button"], [role="menuitem"], [role="tab"], [role="switch"]';
    const PROSE_INLINE_LEAF_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'EM', 'B', 'I', 'SPAN', 'A']);

    // 0 = unblocked, 1 = soft-blocked (user-input-step / contenteditable / monaco-editor outer),
    // 2 = hard-blocked (SKIP_TRANSLATION_ATTR / BLOCKED_TAGS / view-lines / terminal: zero subtree work),
    // 3 = prose-blocked (planner-response-text: skip AI markdown text in O(1), still allow inner buttons/summary controls)
    // Cache encoding: -1 = 2 (hard), v*2 = 0 (unblocked), -v*2 = 1 (soft), -(v*2+1) = 3 (prose, versioned)
    function getElementBlockedState(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return 0;
        const v0 = blockedCacheVersion * 2;
        const cached = blockedZoneCache.get(el);
        if (cached !== undefined) {
            if (cached === -1) return 2;
            if (cached === v0) return 0;
            if (cached === -v0) return 1;
            if (cached === -(v0 + 1)) {
                const dynRole = el.getAttribute ? el.getAttribute('role') : null;
                if (dynRole && PROSE_CONTROL_ROLES.has(dynRole)) {
                    blockedZoneCache.set(el, v0);
                    return 0;
                }
                return 3;
            }
        }

        if (el.hasAttribute(SKIP_TRANSLATION_ATTR)) {
            blockedZoneCache.set(el, -1);
            return 2;
        }
        if (isKupaDeskOwnElement(el)) {
            blockedZoneCache.set(el, -1);
            return 2;
        }
        if (el.hasAttribute('data-uri') && /^file:\\/\\//i.test(el.getAttribute('data-uri') || '')) {
            blockedZoneCache.set(el, -1);
            return 2;
        }
        const role = el.getAttribute('role');
        if (role === 'tree' || role === 'treeitem') {
            blockedZoneCache.set(el, -1);
            return 2;
        }
        const prev = el.previousElementSibling;
        const prevTestId = prev ? prev.getAttribute?.('data-testid') : null;
        if (prev && (prev.hasAttribute('data-ag-thought-header') || prevTestId === 'thinking-collapsible-trigger') && el.parentElement && hasOnlyThoughtHeaderAndBody(el.parentElement) && !containsToolActivityNode(el)) {
            applyThoughtHardBlock(el);
            return 2;
        }

        const tag = el.tagName ? el.tagName.toUpperCase() : '';
        if (tag && BLOCKED_TAGS_SET.has(tag)) {
            blockedZoneCache.set(el, -1);
            return 2;
        }
        if (tag === 'NAV' && el.getAttribute('aria-label') === 'File path breadcrumbs') {
            blockedZoneCache.set(el, -1);
            return 2;
        }

        const testId = el.getAttribute('data-testid');
        if (testId === 'planner-response-text') {
            blockedZoneCache.set(el, -(v0 + 1));
            return 3;
        }
        if (testId === 'file-title-name' || testId === 'code-gutter' || prevTestId === 'file-title-name' || prevTestId === 'file-tree-node-icon' || el.hasAttribute('data-line-tokens')) {
            blockedZoneCache.set(el, -1);
            return 2;
        }

        const tabId = el.getAttribute('data-tab-id');
        if (tabId && /^(?:file|directory|artifact|bgtask)__.+/i.test(tabId)) {
            blockedZoneCache.set(el, -1);
            return 2;
        }

        const className = el.className || '';
        if (typeof className === 'string' && className.length > 0) {
            if (HARD_PRUNED_CLASS_REGEX.test(className)) {
                blockedZoneCache.set(el, -1);
                return 2;
            }
            if (className === 'whitespace-nowrap truncate' && prev && prev.className === 'shrink-0 h-4 w-4 flex items-center justify-center') {
                blockedZoneCache.set(el, -1);
                return 2;
            }
        }

        if (isSwarmBoardDocument()) {
            const elId = el.id || '';
            if (elId === 'swarm-title' || testId === 'swarm-title') {
                const stText = norm(getBoundedTextContent(el, 4, 40) || '');
                return (stText === 'Untitled swarm' || stText === '未命名蜂群') ? 0 : 2;
            }
            if (elId === 'raw' || elId === 'ov-frame') {
                blockedZoneCache.set(el, -1);
                return 2;
            }
            if (el.classList) {
                const cl = el.classList;
                if (cl.contains('msg-body') || cl.contains('msg-author') || cl.contains('msg-to') ||
                    cl.contains('ov-who') || cl.contains('ov-iframe') ||
                    cl.contains('o2-runsum') || cl.contains('o2-runt') || cl.contains('o2-runnote') ||
                    cl.contains('o2-tt') || cl.contains('o2-donem') || cl.contains('o2-thg') ||
                    cl.contains('o2-mauth') || cl.contains('o2-mrole') || cl.contains('o2-wchip') ||
                    cl.contains('o2-rcap') || cl.contains('o2-tvcap') || cl.contains('o2-rwhen') ||
                    cl.contains('o2-tvwhen')) {
                    blockedZoneCache.set(el, -1);
                    return 2;
                }
                if (cl.contains('path') && el.parentElement && el.parentElement.id === 'raw-meta') {
                    blockedZoneCache.set(el, -1);
                    return 2;
                }
            }
            const directParent = el.parentElement;
            if (directParent && directParent.classList) {
                const pcl = directParent.classList;
                if ((tag === 'B' || tag === 'P') && (pcl.contains('o2-goal') || pcl.contains('o2-cb'))) {
                    blockedZoneCache.set(el, -1);
                    return 2;
                }
                if (tag === 'P' && pcl.contains('o2-lb')) {
                    blockedZoneCache.set(el, -1);
                    return 2;
                }
                if (tag === 'B' && pcl.contains('o2-tht')) {
                    const o2tHost = directParent.closest ? directParent.closest('[data-o2t]') : null;
                    const o2tId = o2tHost ? (o2tHost.getAttribute('data-o2t') || '') : '';
                    if (o2tId !== 't-asks' && o2tId !== 't-other') {
                        blockedZoneCache.set(el, -1);
                        return 2;
                    }
                }
            }
            if ((tag === 'B' || tag === 'P') && el.closest && el.closest('.o2-ask')) {
                blockedZoneCache.set(el, -1);
                return 2;
            }
        }

        let ownSoftBlocked = false;
        if (BLOCKED_TEST_IDS.has(testId) || el.getAttribute('contenteditable') === 'true') {
            ownSoftBlocked = true;
        } else if (typeof className === 'string' && className.length > 0) {
            for (let i = 0; i < BLOCKED_CLASSES.length; i++) {
                if (className.includes(BLOCKED_CLASSES[i])) {
                    ownSoftBlocked = true;
                    break;
                }
            }
        }

        const parent = el.parentElement || (el.parentNode && el.parentNode.host);
        const parentState = parent ? getElementBlockedState(parent) : 0;
        if (parentState === 2) {
            blockedZoneCache.set(el, -1);
            return 2;
        }
        if (parentState === 3) {
            if (tag === 'BUTTON' || tag === 'SUMMARY' || (role && PROSE_CONTROL_ROLES.has(role))) {
                blockedZoneCache.set(el, v0);
                return 0;
            }
            blockedZoneCache.set(el, -(v0 + 1));
            return 3;
        }
        const finalState = (ownSoftBlocked || parentState === 1) ? 1 : 0;
        blockedZoneCache.set(el, finalState === 1 ? -v0 : v0);
        return finalState;
    }

    function isInBlockedZone(node) {
        if (!node) return false;
        const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (getElementBlockedState(el) !== 0) return true;
        if (node.nodeType === Node.TEXT_NODE && isInSkillItemContext(node)) return true;
        return false;
    }

    // Folder is a product label only in the Add Context menu, alongside these
    // fixed actions. Never add this generic word to the global dictionary.
    function translateAttachmentMenuFolder(node, value) {
        if (norm(value) !== 'Folder') return false;
        const label = node.parentElement;
        if (!label || label.tagName !== 'SPAN' || label.childNodes.length !== 1) return false;
        const row = label.parentElement;
        const group = row?.parentElement;
        if (row?.getAttribute('role') !== 'menuitem' || group?.getAttribute('role') !== 'group') return false;
        const menu = group.closest('[role="menu"]');
        if (!menu || isInBlockedZone(menu)) return false;
        const heading = Array.from(group.children).find(element =>
            element.getAttribute('role') !== 'menuitem' && /^(?:Add Context|添加上下文)$/.test(norm(element.textContent)));
        if (!heading) return false;
        const labels = Array.from(group.children)
            .filter(element => element.getAttribute('role') === 'menuitem')
            .flatMap(element => Array.from(element.children)
                .filter(child => child.tagName === 'SPAN' && child.childNodes.length === 1)
                .map(child => norm(child.textContent)));
        if (![['Media', '媒体'], ['Mentions', '提及'], ['Actions', '操作']]
            .every(variants => variants.some(text => labels.includes(text)))) return false;
        replaceTextNode(node, '文件夹');
        return true;
    }

    // "New" is a generic word (the model picker shows a "New" badge), so it is
    // never added to the dictionary. Translate it only when it is the sole
    // label of a button and a bounded ancestor is the Automations page.
    const AUTOMATION_PAGE_TITLE_REGEX = /(?:Automations|自动化)/;
    const AUTOMATION_PAGE_SIGNAL_REGEX = /(?:No automations yet|暂无自动化任务|Run a prompt on a schedule|按计划运行提示词|Next run|下次运行|Last run|上次运行|Paused\\. Resume it|已暂停\\. 请恢复)/i;
    function translateAutomationNewButton(node, value) {
        if (norm(value) !== 'New') return false;
        const label = node.parentElement;
        if (!label || isInBlockedZone(label) || isContentBodyContainer(label)) return false;

        let button = null;
        let curr = label;
        for (let depth = 0; curr && depth < 3; depth++) {
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            const role = curr.getAttribute ? curr.getAttribute('role') : null;
            if (role === 'option' || role === 'menuitem' || role === 'listbox' || role === 'menu') return false;
            if (tag === 'BUTTON' || role === 'button' || tag === 'A') {
                button = curr;
                break;
            }
            curr = curr.parentElement;
        }
        if (!button || norm(getBoundedTextContent(button, 8, 40) || '') !== 'New') return false;

        curr = button.parentElement;
        for (let depth = 0; curr && depth < 8; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const role = curr.getAttribute ? curr.getAttribute('role') : null;
            if (role === 'dialog' || role === 'listbox' || role === 'menu') return false;
            const text = getBoundedTextContent(curr, 400, 4000);
            if (text === null) return false;
            const t = norm(text);
            if (AUTOMATION_PAGE_TITLE_REGEX.test(t) && AUTOMATION_PAGE_SIGNAL_REGEX.test(t)) {
                replaceTextNode(node, '新建');
                return true;
            }
            curr = curr.parentElement;
        }
        return false;
    }

    // The product-owned attachment label is rendered inside the protected
    // user-input container. Match its exact source structure so user text,
    // comment bodies, file names, and other descendants remain untouched.
    // The "3m ago" timestamp beside the copy / undo buttons under a sent
    // message lives inside the protected user-input container. Only accept a
    // text node that is exactly a relative time and whose nearby action row
    // holds buttons but no other text, so the user's own prompt is untouched.
    const MESSAGE_ACTION_TIMESTAMP_REGEX = /^(?:now|just\\s+now|\\d+\\s*(?:s|m|h|d|w|mo|yr|y)\\s+ago|\\d+\\s*(?:secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?)\\s+ago)$/i;
    function isMessageActionTimestamp(node) {
        if (!node) return false;
        const text = norm(node.nodeType === Node.TEXT_NODE ? node.nodeValue : node.textContent);
        if (!MESSAGE_ACTION_TIMESTAMP_REGEX.test(text)) return false;
        let curr = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; curr && depth < 4; depth++) {
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (tag === 'P' || tag === 'LI' || tag === 'PRE' || tag === 'CODE' || tag === 'BLOCKQUOTE') return false;
            const cls = typeof curr.className === 'string' ? curr.className : '';
            if (/(?:prose|markdown)/i.test(cls)) return false;
            if (curr.getAttribute?.('data-testid') === 'user-input-step') return false;
            let visited = 0;
            let rowText = '';
            let hasButton = false;
            let overflow = false;
            const visit = (n) => {
                if (overflow) return;
                if (++visited > 60) { overflow = true; return; }
                if (n.nodeType === Node.TEXT_NODE) {
                    rowText += n.nodeValue || '';
                    if (rowText.length > 80) overflow = true;
                    return;
                }
                if (n.nodeType !== Node.ELEMENT_NODE) return;
                const nTag = n.tagName ? n.tagName.toUpperCase() : '';
                const nCls = typeof n.className === 'string' ? n.className : '';
                if (nTag === 'BUTTON' || n.getAttribute?.('role') === 'button') { hasButton = true; return; }
                if (nTag === 'SVG' || /(?:google-symbols|material-symbols|material-icons|codicon)/i.test(nCls)) return;
                for (const child of n.childNodes) visit(child);
            };
            visit(curr);
            if (overflow || norm(rowText) !== text) return false;
            if (hasButton) return true;
            curr = curr.parentElement;
        }
        return false;
    }

    function translateSideQuestionOriginPrefix(text) {
        if (text === "Started from") return "发起自";
        if (text === "Started during") return "进行中发起自";
        return null;
    }

    function translateSideQuestionOriginFallbackTarget(text) {
        if (text === "the main conversation") return "主会话";
        if (text === "the subagent conversation") return "子智能体会话";
        return null;
    }

    function translateSideQuestionOriginAttr(value, el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE || el.getAttribute?.("data-testid") !== "side-question-origin") {
            return null;
        }
        const normalized = norm(value);
        if (!normalized) return null;

        let match = normalized.match(/^(Started from|Started during)\\s+([\\s\\S]+?)\\.\\s+Show in (main conversation|subagent conversation)$/);
        if (match) {
            const prefix = translateSideQuestionOriginPrefix(match[1]);
            const origin = translateSideQuestionOriginFallbackTarget(match[2]) || match[2];
            const scope = match[3] === "main conversation" ? "主会话" : "子智能体会话";
            return prefix + " " + origin + ". 在" + scope + "中显示";
        }

        match = normalized.match(/^(Started from|Started during)\\s+([\\s\\S]+)$/);
        if (match) {
            const prefix = translateSideQuestionOriginPrefix(match[1]);
            const origin = translateSideQuestionOriginFallbackTarget(match[2]) || match[2];
            return prefix + " " + origin;
        }
        return null;
    }

    function getSideQuestionOriginTextNodeTranslation(node, valNorm) {
        if (!node || !valNorm) return null;
        const parentSpan = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (!parentSpan || parentSpan.tagName?.toUpperCase() !== "SPAN") return null;
        const originBtn = parentSpan.parentElement;
        if (!originBtn || originBtn.getAttribute?.("data-testid") !== "side-question-origin") return null;

        const spanClass = typeof parentSpan.className === "string" ? parentSpan.className : "";
        if (spanClass.includes("truncate")) {
            return translateSideQuestionOriginFallbackTarget(valNorm);
        }
        const prefix = translateSideQuestionOriginPrefix(valNorm);
        if (prefix) return prefix;
        if (valNorm === "Show") return "显示";
        return null;
    }

    function getProtectedProductUiTranslation(node, value) {
        const normalized = norm(value);
        const lower = normalized.toLowerCase();

        const sideOriginTrans = getSideQuestionOriginTextNodeTranslation(node, normalized);
        if (sideOriginTrans) return sideOriginTrans;

        if (isMessageActionTimestamp(node)) {
            const relativeTime = getRelativeTimeTranslation(normalized, node);
            if (relativeTime) return relativeTime;
            if (/^now$/i.test(normalized)) return "刚刚";
        }

        if (lower === 'commented on:') {
            const label = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
            if (!label || label.tagName?.toUpperCase() !== 'SPAN') return null;

            const labelClass = typeof label.className === 'string' ? label.className : '';
            if (!labelClass.includes('text-sm') || !labelClass.includes('text-secondary-foreground')) return null;

            const row = label.parentElement;
            const rowClass = typeof row?.className === 'string' ? row.className : '';
            if (!rowClass.includes('items-center') || !rowClass.includes('flex-wrap')) return null;

            let current = row;
            let userInput = null;
            while (current) {
                if (current.getAttribute?.('data-testid') === 'user-input-step') {
                    userInput = current;
                    break;
                }
                current = current.parentElement || (current.getRootNode?.().host ?? null);
            }
            if (!userInput) return null;

            if (map.has(normalized)) return map.get(normalized);
            return lowerMap.get(lower) ?? null;
        }

        if (normalized === 'Comment' || normalized === 'Quote') {
            let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
            let interactiveControl = null;
            let inMenu = false;
            let inUnsafeContent = false;
            for (let depth = 0; current && depth < 5; depth++) {
                if (current === document.body || current === document.documentElement) break;
                if (current.nodeType === Node.ELEMENT_NODE) {
                    const tag = current.tagName ? current.tagName.toUpperCase() : '';
                    const cls = typeof current.className === 'string' ? current.className : '';
                    if (tag === 'P' || tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'PRE' || tag === 'CODE' || tag === 'ARTICLE' || /^H[1-6]$/.test(tag) || current.getAttribute?.('contenteditable') === 'true' || /(?:prose|markdown|view-line|view-lines|xterm)/i.test(cls)) {
                        inUnsafeContent = true;
                        break;
                    }
                    const role = current.getAttribute ? current.getAttribute('role') : null;
                    if (role === 'menu') {
                        inMenu = true;
                    }
                    if (!interactiveControl && (tag === 'BUTTON' || role === 'menuitem' || role === 'button' || /(?:cursor-pointer)/i.test(cls))) {
                        const ctrlText = getBoundedTextContent(current, 8, 40);
                        if (ctrlText !== null && norm(ctrlText) === normalized) {
                            interactiveControl = current;
                        }
                    }
                }
                current = current.parentElement || (current.getRootNode?.().host ?? null);
            }
            if (!inUnsafeContent && (interactiveControl || inMenu)) {
                return normalized === 'Comment' ? "评论" : "引用";
            }
        }

        const linesMatch = normalized.match(/^(\\+)?\\s*(\\d+)\\s+more\\s+lines?$/i);
        if (linesMatch) {
            let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
            let inTerminal = false;
            let inCodeLine = false;
            while (current) {
                if (current.nodeType === Node.ELEMENT_NODE) {
                    const className = typeof current.className === 'string' ? current.className : '';
                    if (className.includes('terminal') || className.includes('xterm') || className.includes('output-view') || className.includes('debug-console')) inTerminal = true;
                    if (className.includes('view-line')) inCodeLine = true;
                }
                current = current.parentElement || (current.parentNode && current.parentNode.host);
            }
            if (!inTerminal && !inCodeLine) {
                return (linesMatch[1] ? linesMatch[1] : "") + linesMatch[2] + " 行代码";
            }
        }

        if (/^Ask\\s+anything(?:,\\s*|\\s+)@\\s*to\\s+mention(?:,\\s*|\\s+)[\\\\/]\\s*for\\s+actions$/i.test(normalized)) {
            return "提问任何问题，使用 @ 提及，/ 执行操作";
        }
        if (/^Ask\\s+anything(?:,\\s*|\\s+)@\\s*to\\s+mention$/i.test(normalized)) {
            return "提问任何问题，使用 @ 提及";
        }
        if (/^Ask\\s+anything$/i.test(normalized)) {
            return "提问任何问题";
        }

        let match = normalized.match(/^Voice\\s+speed,\\s*([0-9.]+x)$/i);
        if (match) return "语速，" + match[1];

        match = normalized.match(/^Started\\s+voice\\s+chat\\s*[·•]\\s*(.+)$/i);
        if (match) return "已开始语音会话 · " + match[1];

        match = normalized.match(/^Stopped\\s+voice\\s+chat\\s*[·•]\\s*(.+)$/i);
        if (match) {
            let dur = match[1]
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            return "已结束语音会话 · " + dur;
        }

        match = normalized.match(/^Voice\\s+chat\\s*[·•]\\s*(.+?)(?:\\s*[·•]\\s*(.+))?$/i);
        if (match) {
            const formatDur = (s) => s
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            if (match[2]) {
                return "语音会话 · " + match[1] + " · " + formatDur(match[2]);
            }
            if (/\\d+\\s*[hms]/i.test(match[1])) {
                return "语音会话 · " + formatDur(match[1]);
            }
            return "语音会话 · " + match[1];
        }

        match = normalized.match(/^[·•]\\s*(\\d{1,2}:\\d{2})\\s*[·•]\\s*(.+)$/);
        if (match) {
            const dur = match[2]
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            return " · " + match[1] + " · " + dur;
        }

        match = normalized.match(/^[·•]\\s*(.+)$/);
        if (match && /\\d+\\s*[hms]/i.test(match[1])) {
            const dur = match[1]
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            return " · " + dur;
        }

        if (/^Voice\\s+chat$/i.test(normalized)) return "语音会话";
        if (/^Voice\\s+transcript$/i.test(normalized)) return "语音逐字稿";
        if (/^Voice\\s+speed$/i.test(normalized)) return "语速";
        if (/^Listening\\.\\s*Ask\\s+anything\\.$/i.test(normalized)) return "正在聆听. 请随时提问.";

        match = normalized.match(/^E\\.g\\.\\s*(locations[\\\\/]global[\\\\/]workforcePools(?:\\.\\.\\.|…)?)$/i);
        if (match) return "例如 " + match[1];

        if (!/^(?:Searching|No\\b|\\.|…|正在搜索)/i.test(normalized)) return null;

        let searchingContainer = null;
        let p = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; p && depth < 4; depth++) {
            const pRaw = getBoundedTextContent(p, 12, 120);
            if (pRaw === null) break;
            const pText = norm(pRaw);
            if (/^Searching(?:\\s*\\.){1,3}$/i.test(pText) || /^Searching\\s*…$/i.test(pText)) {
                searchingContainer = p;
                break;
            }
            if (!searchingContainer && getSearchingStatusTranslation(pText)) {
                searchingContainer = p;
            }
            p = p.parentElement || (p.parentNode && p.parentNode.host);
        }

        const searchingTrans = (searchingContainer ? getSearchingStatusTranslation(searchingContainer.textContent) : null)
            || getSearchingStatusTranslation(value);
        if (searchingTrans) {
            let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
            let inTerminal = false;
            let inCodeLine = false;
            let inPreOrCode = false;

            while (current) {
                if (current.nodeType === Node.ELEMENT_NODE) {
                    const tag = current.tagName?.toUpperCase();
                    if (tag === 'CODE' || tag === 'PRE') inPreOrCode = true;
                    const className = typeof current.className === 'string' ? current.className : '';
                    if (className.includes('terminal') || className.includes('xterm') || className.includes('output-view') || className.includes('debug-console')) inTerminal = true;
                    if (className.includes('view-line')) inCodeLine = true;
                }
                current = current.parentElement || (current.parentNode && current.parentNode.host);
            }

            if (!inTerminal && !inCodeLine && !inPreOrCode) {
                const targetContainer = searchingContainer || node.parentElement;
                if (targetContainer && norm(targetContainer.textContent) !== norm(value)) {
                    const siblings = collectTextNodes(targetContainer);
                    const searchingIdx = siblings.findIndex(t => /Searching|正在搜索/i.test(norm(t.nodeValue)));
                    if (searchingIdx >= 0) {
                        for (let i = 0; i < siblings.length; i++) {
                            if (siblings[i] !== node) {
                                replaceTextNode(siblings[i], i === searchingIdx ? searchingTrans : '');
                            }
                        }
                    }
                }
                return searchingTrans;
            }
        }

        return null;
    }

    function isInCommentContext(node) {
        let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; current && depth < 10; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            const rawText = getBoundedTextContent(current, 400, 6000);
            if (rawText === null) break;
            const text = norm(rawText);
            if (text.length <= 6000 && /(?:Comments?|评论)\\s*[（(]\\s*\\d+\\s*[)）]/i.test(text)) return true;
            if (text.length <= 2000 && /(?:Save Comment|保存评论|Submit comment|提交评论|Add Comment|添加评论)/i.test(text)) return true;
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    function isInConversationTimestampContext(node) {
        if (!node) return false;
        let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; current && depth < 12; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;

            const testId = current.getAttribute ? current.getAttribute('data-testid') : null;
            if (testId === 'user-input-step' || testId === 'agent-message' || testId === 'agent-response' || testId === 'agent-turn') {
                return false;
            }
            if (
                testId === 'conversation-list-sidebar' ||
                testId === 'overview-panel' ||
                testId === 'conversation-navigator' ||
                testId === 'running-items-panel' ||
                testId === 'sidebar-navigation-items' ||
                current.hasAttribute?.('data-cascade-id')
            ) {
                return true;
            }
            const cls = typeof current.className === 'string' ? current.className : '';
            if (/(?:prose|markdown)/i.test(cls)) return false;

            const metadata = [
                current.className,
                current.getAttribute?.('id'),
                current.getAttribute?.('data-testid'),
                current.getAttribute?.('aria-label'),
                current.getAttribute?.('title')
            ].filter(valuePart => typeof valuePart === 'string').join(' ');
            if (/(?:^|[-_\\s])(?:conversation-list|conversations-list|conversation-history|history-list|overview-panel|running-items)(?:[-_\\s]|$)/i.test(metadata)) return true;

            const rawText = getBoundedTextContent(current, 800, 20000);
            if (rawText !== null) {
                const text = norm(rawText);
                if (text.length <= 20000) {
                    const hasConversationSections =
                        (/(?:Other Conversations|其他会话)/i.test(text) &&
                            /(?:Current|当前|Search all conversations|搜索所有会话)/i.test(text)) ||
                        (/(?:Inbox|收件箱|New Conversation|新建对话|新建会话)/i.test(text) &&
                            /(?:Working|工作中|Earlier|较早|Projects|项目|Automations|自动化)/i.test(text));
                    if (hasConversationSections) return true;
                }
            }
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    function getTimestampNowTranslation(node, value) {
        const normalized = norm(value);
        if (!/^now$/i.test(normalized)) return null;
        if (!node) return null;

        if (isContentBodyContainer(node) && !isMessageActionTimestamp(node)) return null;
        if (isMessageActionTimestamp(node)) return "刚刚";

        let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        let timestampLike = false;
        let explicitTimestamp = false;
        let timestampElement = null;
        let compactRow = null;
        for (let depth = 0; current && depth < 3; depth++) {
            const rawSelf = getBoundedTextContent(current, 12, 32);
            if (rawSelf === null || norm(rawSelf) !== normalized) break;
            const tag = current.tagName?.toUpperCase();
            const isVolatileTimestamp = current.getAttribute?.('data-screenshot-volatile') === 'true';
            const cls = typeof current.className === 'string' ? current.className : '';
            const isTabularMuted = /\\btabular-nums\\b/.test(cls) && /(?:opacity-\\d+|text-muted-foreground|text-secondary-foreground)/.test(cls);
            const prevSib = current.previousElementSibling;
            const afterMiddleDot = Boolean(prevSib && (prevSib.textContent || '').trim() === '·');
            const metadata = [
                current.className,
                current.getAttribute?.('id'),
                current.getAttribute?.('data-testid'),
                current.getAttribute?.('aria-label'),
                current.getAttribute?.('title')
            ].filter(valuePart => typeof valuePart === 'string').join(' ');
            if (
                tag === 'TIME' ||
                current.hasAttribute?.('datetime') ||
                isVolatileTimestamp ||
                isTabularMuted ||
                afterMiddleDot ||
                /(?:^|[-_\\s])(?:time|timestamp|date|muted|secondary|caption)(?:[-_\\s]|$)|(?:^|\\s)text-xs(?:\\s|$)/i.test(metadata)
            ) {
                timestampLike = true;
                explicitTimestamp =
                    tag === 'TIME' ||
                    current.hasAttribute?.('datetime') ||
                    isVolatileTimestamp ||
                    afterMiddleDot ||
                    /(?:^|[-_\\s])(?:time|timestamp|date)(?:[-_\\s]|$)/i.test(metadata);
                timestampElement = current;
                break;
            }
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        if (timestampLike && (explicitTimestamp || isInCommentContext(node))) return "刚刚";

        current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; current && depth < 5; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            const rawRow = getBoundedTextContent(current, 48, 240);
            if (rawRow === null) break;
            const text = norm(rawRow);
            if (text !== normalized) {
                if (text.length <= 240) compactRow = current;
                break;
            }
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }

        // Conversation rows render the title and a muted relative timestamp as
        // siblings or nested cells. Require both that compact row and a nearby
        // conversation-list signal so ordinary standalone "now" stays intact.
        if (!compactRow || !isInConversationTimestampContext(node)) return null;
        if (timestampLike && (explicitTimestamp || timestampElement?.parentElement === compactRow || (timestampElement && compactRow.contains(timestampElement)))) return "刚刚";
        return null;
    }

    function getRecentProjectSectionTranslation(node, value) {
        const normalized = norm(value);
        const match = normalized.match(/^Recent in\\s+(.+)$/i);
        if (!match || match[1].length > 160 || !isInConversationTimestampContext(node)) return null;
        return match[1] + " 中的近期会话";
    }

    function isInDeleteTaskDialogContext(node) {
        let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; current && depth < 10; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            const rawText = getBoundedTextContent(current, 120, 1600);
            if (rawText === null) break;
            const text = norm(rawText);
            const hasTitle = /(?:Delete Task|删除任务)/i.test(text);
            const hasConfirmation = /Are you sure you want to delete|This action cannot be undone|您确定要删除(?:计划)?任务|此操作无法撤销/i.test(text);
            if (text.length <= 1600 && hasTitle && hasConfirmation) return true;
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    function getDeleteTaskConfirmationTranslation(node, value) {
        const normalized = norm(value);
        if (!/^Are you sure you want to delete/i.test(normalized) && !/^\\?/i.test(normalized)) return null;
        if (!isInDeleteTaskDialogContext(node)) return null;

        let match = normalized.match(/^Are you sure you want to delete(?:\\s+the scheduled task)?\\s+(.+?)\\?\\s*(?:This action cannot be undone\\.?|此操作无法撤销。?)$/i);
        if (match) return "您确定要删除任务 " + match[1] + " 吗？此操作无法撤销";

        match = normalized.match(/^Are you sure you want to delete(?:\\s+the scheduled task)?(?:\\s+(.+))?$/i);
        if (match) return "您确定要删除任务" + (match[1] ? " " + match[1] : " ");

        if (/^\\?\\s*(?:This action cannot be undone\\.?|此操作无法撤销。?)?$/i.test(normalized)) {
            return /(?:This action cannot be undone|此操作无法撤销)/i.test(normalized)
                ? " 吗？此操作无法撤销"
                : " 吗？";
        }
        return null;
    }

    function findLastTextNode(node) {
        if (!node) return null;
        if (node.nodeType === Node.TEXT_NODE) {
            return node.nodeValue && node.nodeValue.trim() ? node : null;
        }
        if (!node.childNodes) return null;
        for (let i = node.childNodes.length - 1; i >= 0; i--) {
            const found = findLastTextNode(node.childNodes[i]);
            if (found) return found;
        }
        return null;
    }

    function findPreviousTextNode(node) {
        let current = node;
        for (let depth = 0; current && depth < 4; depth++) {
            if (current === document.body || current === document.documentElement) break;
            let sibling = current.previousSibling;
            let steps = 0;
            while (sibling && ++steps <= 8) {
                if (sibling.nodeType !== Node.ELEMENT_NODE || !sibling.children || sibling.children.length <= 6) {
                    const found = findLastTextNode(sibling);
                    if (found) return found;
                }
                sibling = sibling.previousSibling;
            }
            const parent = current.parentNode || current.host || null;
            if (parent && parent.children && parent.children.length > 10) break;
            current = parent;
        }
        return null;
    }

    function findFirstTextNode(node) {
        if (!node) return null;
        if (node.nodeType === Node.TEXT_NODE) {
            return node.nodeValue && node.nodeValue.trim() ? node : null;
        }
        if (!node.childNodes) return null;
        for (let i = 0; i < node.childNodes.length; i++) {
            const found = findFirstTextNode(node.childNodes[i]);
            if (found) return found;
        }
        return null;
    }

    function findNextTextNode(node) {
        let current = node;
        for (let depth = 0; current && depth < 4; depth++) {
            if (current === document.body || current === document.documentElement) break;
            let sibling = current.nextSibling;
            let steps = 0;
            while (sibling && ++steps <= 8) {
                if (sibling.nodeType !== Node.ELEMENT_NODE || !sibling.children || sibling.children.length <= 6) {
                    const found = findFirstTextNode(sibling);
                    if (found) return found;
                }
                sibling = sibling.nextSibling;
            }
            const parent = current.parentNode || current.host || null;
            if (parent && parent.children && parent.children.length > 10) break;
            current = parent;
        }
        return null;
    }

    function replaceTextNode(node, value) {
        if (!node) return false;
        translatedValues.set(node, value);
        if (node.nodeValue === value) return false;
        node.nodeValue = value;
        return true;
    }

    const EXPLORED_STATUS_SUFFIX = '[>v›∨˅⌄▼▽⋁\\u2228\\u02c5\\u2304\\u25bc\\u25bd\\u276f\\u2193]';
    const EXPLORED_HEADER_REGEX = new RegExp('^(?:(Explored)\\\\s+)?(.+?)(\\\\s*' + EXPLORED_STATUS_SUFFIX + ')?\\\\s*$', 'i');
    const EXPLORED_SUFFIX_REGEX = new RegExp('^(.+?)(\\\\s*' + EXPLORED_STATUS_SUFFIX + ')?\\\\s*$', 'i');
    const STATUS_ITEM_REGEX = new RegExp('^(files?|folders?|pages?|search(?:es)?|tasks?|commands?|tools?|rules?|repos(?:itories)?|images?|actions?)(\\\\s*,\\\\s*|\\\\s*' + EXPLORED_STATUS_SUFFIX + ')?$', 'i');

    function isCollapsibleActivityHeader(str) {
        if (!str || typeof str !== 'string') return false;
        const trimmed = str.trim();
        if (trimmed.length > 160) return false;
        if (!/^(?:Thought|Thinking|Explored|Exploring|Ran|Running|Edited|Editing)\\b/i.test(trimmed)) return false;

        if (/^(?:Thought for|Thinking for)\\s+[\\d\\w\\s,.<]+?(?:\\s*(?:\\.{1,3}|…))?(?:\\s*[>v›❯〉→∨˅⌄▼▽⋁↓])?\\s*$/i.test(trimmed)) {
            return true;
        }
        if (/^Thinking(?:(?:\\s*\\.)|(?:\\s*…))*\\s*$/i.test(trimmed)) {
            return true;
        }

        const match = trimmed.match(EXPLORED_HEADER_REGEX);
        if (match) {
            const rawContent = match[2].trim().replace(/,\\s*$/, '');
            const items = rawContent.split(/\\s*,\\s*/);
            let countedValid = true;
            for (const item of items) {
                const itemMatch = item.trim().match(/^(?:(explored|ran|run|executed|edited)\\s+)?(\\d+)\\s+(files?|folders?|pages?|search(?:es)?|tasks?|commands?|tools?|rules?|repos(?:itories)?|images?|actions?|artifacts?)$/i);
                if (!itemMatch) {
                    countedValid = false;
                    break;
                }
            }
            if (countedValid && items.length > 0) return true;
        }

        const suffixMatch = trimmed.match(EXPLORED_SUFFIX_REGEX);
        if (!suffixMatch) return false;
        const clauseSource = suffixMatch[1].trim().replace(/,\\s*$/, '');
        const clauses = clauseSource.split(/\\s*,\\s*/);
        let hasNoun = false;

        for (const clause of clauses) {
            const c = clause.trim();
            let cm = c.match(/^(Exploring|Explored)(?:\\s+(files?|artifacts?))?$/i);
            if (cm) {
                if (cm[2]) hasNoun = true;
                continue;
            }
            cm = c.match(/^(Running|Ran)\\s+(commands?)$/i);
            if (cm) {
                hasNoun = true;
                continue;
            }
            cm = c.match(/^(Editing|Edited)(?:\\s+(files?|artifacts?))?$/i);
            if (cm) {
                if (cm[2]) hasNoun = true;
                continue;
            }
            return false;
        }

        if (clauses.length === 0 || (clauses.length === 1 && !hasNoun && !suffixMatch[2])) {
            return false;
        }
        return true;
    }

    function collectTextNodes(element) {
        const nodes = [];
        if (!element || !element.childNodes) return nodes;
        const visit = current => {
            if (current.nodeType === Node.TEXT_NODE) {
                nodes.push(current);
                return;
            }
            if (!current.childNodes) return;
            for (const child of current.childNodes) visit(child);
        };
        visit(element);
        return nodes;
    }

    // The commit-dialog summary is split around its file count, arrow icon,
    // and branch name. Reorder only the text nodes in that bounded row; keep
    // the icon and runtime Git ref nodes intact.
    function translateCommitSummaryContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        if (getBoundedTextContent(element, 32, 240) === null) return false;

        const isElementBlocked = isInBlockedZone(element);
        const textNodes = collectTextNodes(element);
        if (textNodes.length < 2) return false;

        const isBlocked = isElementBlocked || textNodes.some(textNode => isInBlockedZone(textNode));
        let parts = getCommitSummaryParts(textNodes.map(textNode => textNode.nodeValue || '').join(''));

        const nonEmptyIndexes = textNodes
            .map((textNode, index) => norm(textNode.nodeValue) ? index : -1)
            .filter(index => index >= 0);
        if (nonEmptyIndexes.length < 2) return false;

        const lastNonEmptyVal = norm(textNodes[nonEmptyIndexes[nonEmptyIndexes.length - 1]].nodeValue);
        if (/^(?:to|changes?|更改|files?|个文件)$/i.test(lastNonEmptyVal)) {
            return false;
        }

        // React may update only the count or restore one English fragment
        // after this row was translated. Recover the current count from that
        // bounded intermediate node, then clear only known source fragments.
        if (!parts) {
            const prefixIndex = nonEmptyIndexes[0];
            const targetIndex = nonEmptyIndexes[nonEmptyIndexes.length - 1];
            const prefixMatch = norm(textNodes[prefixIndex].nodeValue)
                .match(/^将\\s*(\\d+)\\s*个文件的更改提交到$/);
            const intermediateNodes = textNodes.slice(prefixIndex + 1, targetIndex);
            const hasOnlyCommitFragments = intermediateNodes.every(textNode => {
                const text = norm(textNode.nodeValue);
                return !text || /^(?:\\d+|to|changes?|更改|files?|个文件|↗|↑)$/i.test(text);
            });
            if (prefixMatch && hasOnlyCommitFragments) {
                const refreshedCount = intermediateNodes
                    .map(textNode => norm(textNode.nodeValue))
                    .find(text => /^\\d+$/.test(text));
                parts = {
                    count: refreshedCount || prefixMatch[1],
                    target: norm(textNodes[targetIndex].nodeValue)
                };
            }
        }
        if (!parts) return false;

        if (isBlocked) {
            return 'skipped';
        }

        // Prefer the smallest matching container so sibling rows cannot be
        // combined when their parent happens to have no additional text.
        if (Array.from(element.children || []).some(child => {
            const childNodes = collectTextNodes(child);
            return childNodes.length > 1 &&
                !childNodes.some(textNode => isInBlockedZone(textNode)) &&
                !!getCommitSummaryParts(childNodes.map(textNode => textNode.nodeValue || '').join(''));
        })) return false;

        const prefixIndex = nonEmptyIndexes[0];
        const targetIndex = nonEmptyIndexes[nonEmptyIndexes.length - 1];
        let changed = replaceTextNode(textNodes[prefixIndex], "将 " + parts.count + " 个文件的更改提交到 ");
        for (let index = prefixIndex + 1; index < targetIndex; index++) {
            // Some builds render the outbound-arrow glyph as text rather than
            // SVG. It is product UI, so preserve it just like the icon form.
            if (/^[↗↑]$/.test(norm(textNodes[index].nodeValue))) continue;
            changed = replaceTextNode(textNodes[index], '') || changed;
        }
        return true;
    }

    function translateCommitSummaryTextNode(node, value) {
        const normalized = norm(value);
        if (!/^(?:Commit|提交|to|changes?|更改|files?|个文件|\\d+)$/i.test(normalized)) return false;

        if (/^\\d+$/.test(normalized)) {
            let countContext = node.parentElement;
            let hasCommitContext = false;
            for (let depth = 0; countContext && depth < 5; depth++) {
                if (countContext === document.body || countContext === document.documentElement || countContext.id === 'root') break;
                if ((countContext.childNodes?.length || 0) > 24) break;
                const rawCtx = getBoundedTextContent(countContext, 32, 240);
                if (rawCtx === null) break;
                const contextText = norm(rawCtx);
                if (contextText.length <= 240 &&
                    /^(?:Commit|提交|将\\s*\\d+\\s*个文件的更改提交到)/i.test(contextText) &&
                    /(?:files?\\s*changes?|个文件.*更改)/i.test(contextText)) {
                    hasCommitContext = true;
                    break;
                }
                countContext = countContext.parentElement || (countContext.getRootNode?.().host ?? null);
            }
            if (!hasCommitContext) return false;
        }

        let current = node.parentElement;
        for (let depth = 0; current && depth < 5; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            if ((current.childNodes?.length || 0) > 24) break;
            const res = translateCommitSummaryContainer(current);
            if (res) return true;
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    const SKILL_PICKER_DISPLAY_ENTRIES = [
        {
            source: 'compact',
            display: "压缩会话",
            descriptions: [
                "Compact the conversation now (summarize history to free up the context window).",
                "Compact the conversation now (summarize history to free up the context window)",
                "立即压缩会话（总结历史记录以释放上下文窗口）。",
                "立即压缩会话（总结历史记录以释放上下文窗口）"
            ]
        },
        {
            source: 'btw',
            display: "快速提问",
            descriptions: [
                'Ask a quick question without interrupting the main conversation.',
                "在不中断主会话的情况下快速提问"
            ]
        },
        {
            source: 'grill-me',
            display: "方案访谈",
            descriptions: [
                'Interview me to align on a plan',
                'Interview me to align on a plan.',
                "通过访谈与我对齐方案"
            ]
        },
        {
            source: 'teamwork',
            display: "团队协作",
            descriptions: [
                'Invoke a team of agents to autonomously tackle large projects',
                'Invoke a team of agents to autonomously tackle large projects.',
                "调用智能体团队自主应对大型项目",
                "调用智能体团队自主应对大型项目."
            ]
        },
        {
            source: 'learn',
            display: "复盘学习",
            descriptions: [
                'Reflect on recent successes or corrections to capture reusable skills or rules.',
                "反思最近的成功或改进，以捕获可复用的技能或规则"
            ]
        },
        {
            source: 'boost',
            display: "多智能体编排",
            descriptions: [
                'Invoke the Boost multi-agent orchestrator for complex tasks',
                'Invoke the Boost multi-agent orchestrator for complex tasks.',
                "调用 Boost 多智能体编排器处理复杂任务"
            ]
        },
        {
            source: 'agy-customizations',
            display: "Antigravity 个性化定制",
            descriptions: [
                'Comprehensive guide and reference for the Antigravity Customization System.',
                "Antigravity 个性化定制系统的综合指南与参考资料"
            ]
        },
        {
            source: 'antigravity-guide',
            display: "Antigravity 使用指南",
            descriptions: [
                'Provides a comprehensive guide, quick reference, and sitemap for Google Antigravity (AGY), including the Antigravity CLI (agy), Antigravity 2.0, Antigravity IDE, Python SDK, slash commands, keybindings, and customizations (skills, rules, MCP, sidecars).',
                "为 Google Antigravity（AGY）提供全面指南、快速参考和网站地图，涵盖 Antigravity CLI（agy）、Antigravity 2.0、Antigravity IDE、Python SDK、斜杠命令、快捷键及个性化定制（技能、规则、MCP 和 Sidecar）"
            ]
        },
        {
            source: 'generative_ui',
            display: "生成式界面",
            descriptions: [
                'How to render rich interactive HTML widgets inline in the chat or as standalone artifacts. Use this skill when you want to show the user diagrams, data visualizations, interactive controls, educational walkthroughs, or any rich visual content beyond plain text and markdown.',
                "介绍如何在会话中以内嵌方式呈现丰富的交互式 HTML 小组件，或将其作为独立交付件呈现。当您需要向用户展示图示、数据可视化、交互控件、教学演示，或任何超出纯文本和 Markdown 范畴的丰富可视化内容时，请使用此技能"
            ]
        },
        {
            source: 'migrate-workflows',
            display: "迁移工作流",
            descriptions: [
                'Automatically migrate legacy workflows to modern skills across global and workspace configurations. Scans for existing workflows, creates target SKILL.md files, and safely archives old workflow files.',
                'Automatically migrate legacy workflows to modern skills across global and workspace configurations.',
                "自动跨全局和工作区配置将旧版工作流迁移至现代技能。扫描现有工作流，创建目标 SKILL.md 文件，并安全归档旧工作流文件",
                "自动跨全局和工作区配置将旧版工作流迁移至现代技能"
            ]
        },
        {
            source: 'migrate-agent-settings',
            display: "迁移智能体设置",
            descriptions: [
                "Migrates the user's MCP servers, skills, slash commands, subagents, and instruction files from other coding agents (Claude Code, Codex, Cursor, Gemini CLI) into one new Antigravity plugin. Use when the user wants to bring over, import, or migrate their setup or config from another agent or tool. Don't use for installing Marketplace plugins or authoring a new plugin from scratch (use the plugin skill).",
                "Migrates the user's MCP servers, skills, slash commands, subagents, and instruction files from other coding agents (Claude Code, Codex, Cursor, Gemini CLI) into one new Antigravity plugin.",
                "Migrates the user's MCP servers, skills, slash commands, subagents, and instruction files from other coding agents (Claude Code, Codex, Cursor, Gemini CLI) into one new Antigravity plugin",
                "将用户的 MCP 服务器、技能、斜杠命令、子智能体及指令文件从其他编程智能体(Claude Code、Codex、Cursor、Gemini CLI)迁移到一个新的 Antigravity 插件中. 当用户希望从其他智能体或工具迁入、导入或迁移其设置或配置时使用. 请勿用于安装插件市场插件或从头编写新插件(请使用 plugin 技能).",
                "将用户的 MCP 服务器、技能、斜杠命令、子智能体及指令文件从其他编程智能体(Claude Code、Codex、Cursor、Gemini CLI)迁移到一个新的 Antigravity 插件中.",
                "将用户的 MCP 服务器、技能、斜杠命令、子智能体及指令文件从其他编程智能体(Claude Code、Codex、Cursor、Gemini CLI)迁移到一个新的 Antigravity 插件中"
            ]
        },
        {
            source: 'run-workflow',
            display: "运行工作流",
            descriptions: [
                "How to write and run a dynamic workflow script with the \`run_workflow\` tool: a Python script that orchestrates many agents with \`agent\`, \`parallel\`, \`pipeline\`, and \`phase\`. Use when a task splits into many independent or staged pieces of agent work (fan out over files, modules, bugs, or review angles, then aggregate), or when the user asks for a workflow. Don't use for a single delegated task (use a subagent) or for legacy workflow files (see migrate-workflows).",
                "How to write and run a dynamic workflow script with the run_workflow tool: a Python script that orchestrates many agents with agent, parallel, pipeline, and phase. Use when a task splits into many independent or staged pieces of agent work (fan out over files, modules, bugs, or review angles, then aggregate), or when the user asks for a workflow. Don't use for a single delegated task (use a subagent) or for legacy workflow files (see migrate-workflows).",
                "How to write and run a dynamic workflow script with the \`run_workflow\` tool",
                "How to write and run a dynamic workflow script with the run_workflow tool",
                "如何使用 \`run_workflow\` 工具编写并运行动态工作流脚本: 一个通过 \`agent\`、\`parallel\`、\`pipeline\` 与 \`phase\` 编排多个智能体的 Python 脚本. 当任务拆分为多个独立或分阶段的智能体工作项(跨文件、模块、Bug 或审查视角扇出，随后聚合)，或当用户要求使用工作流时使用. 请勿用于单个委派任务(请使用子智能体)或旧版工作流文件(请参阅 migrate-workflows).",
                "如何使用 \`run_workflow\` 工具编写并运行动态工作流脚本: 一个通过 \`agent\`、\`parallel\`、\`pipeline\` 与 \`phase\` 编排多个智能体的 Python 脚本",
                "如何使用 \`run_workflow\` 工具编写并运行动态工作流脚本"
            ]
        },
        {
            source: 'permissioned-github',
            display: "GitHub 权限规范",
            descriptions: [
                'Guidelines for interacting with GitHub and request permissions from the user when commands fail due to restrictions in the agent environment.',
                'Guidelines for interacting with GitHub and request permissions from the user when commands fail due to restrictions in the agent environment',
                "与 GitHub 交互的操作准则，并在命令因智能体环境限制而失败时向用户申请权限"
            ]
        },
        {
            source: 'automation',
            display: "定时自动化",
            descriptions: [
                'Interactive guide to design and create a scheduled background automation. Use this skill when the user wants to create an automated or recurring scheduled task (e.g. "summarize my emails every morning", "every Monday send me a to-do list"). Also triggered by the /automation slash command.',
                'Interactive guide to design and create a scheduled background automation.',
                'Interactive guide to design and create a scheduled background automation',
                "交互式设计并创建定时后台自动化的指引。当用户希望创建自动化或周期性计划任务（例如“每天早上汇总我的邮件”、“每周一向我发送待办清单”）时使用此技能。亦可通过 /automation 斜杠命令触发",
                "交互式设计并创建定时后台自动化的指引"
            ]
        },
        {
            source: 'plugin',
            display: "插件管理",
            descriptions: [
                "How to manage and create plugins — namespaced bundles of skills, agents, rules, MCP servers and hooks that install, enable and disable as a single unit. Use this skill when the user wants to enable, disable, install or uninstall a plugin, when they want to create a new plugin, or when a new customization should be packaged into a plugin rather than left loose. Also triggered by the /plugin slash command. Don't use for the underlying customization system itself — discovery roots, loading priority, or authoring a standalone skill, agent, rule, hook or MCP server outside a plugin; see the customizations guide skill for those.",
                "How to manage and create plugins — namespaced bundles of skills, agents, rules, MCP servers and hooks that install, enable and disable as a single unit.",
                "How to manage and create plugins -- namespaced bundles of skills, agents, rules, MCP servers and hooks that install, enable and disable as a single unit.",
                "How to manage and create plugins",
                "如何管理和创建插件 —— 作为单一单元进行安装、启用与禁用的命名空间技能、智能体、规则、MCP 服务器与钩子捆绑包。当用户希望启用、禁用、安装或卸载插件，想要创建新插件，或应当将新的个性化定制打包为插件而非单独留存时使用此技能。亦可通过 /plugin 斜杠命令触发。请勿用于底层个性化定制系统本身 —— 发现根目录、加载优先级，或在插件外部编写独立的技能、智能体、规则、钩子或 MCP 服务器；相关内容请参阅个性化定制指南技能",
                "如何管理和创建插件 —— 作为单一单元进行安装、启用与禁用的命名空间技能、智能体、规则、MCP 服务器与钩子捆绑包",
                "如何管理和创建插件"
            ]
        },
        {
            source: 'ui-extension',
            display: "UI 扩展",
            descriptions: [
                "Build, package, run, and debug UI extensions for Antigravity: interactive web panels that render in the side pane, served by a Node.js sidecar using the built-in Sidecar SDK.",
                "构建、打包、运行并调试 Antigravity 的 UI 扩展：在侧边面板中渲染的交互式 Web 面板，由使用内置 Sidecar SDK 的 Node.js Sidecar 提供服务"
            ]
        },
        {
            source: 'ui-plugin-navigation',
            display: "UI 插件导航",
            descriptions: [
                "Discover UI plugin panels relevant to the current task and surface a one-click pill in chat to open (toggle) them in the side pane. Use when a running UI plugin's panel would help with what the user is doing, or right after the user enables a new UI plugin pane and a shortcut to open it is handy.",
                "发现与当前任务相关的 UI 插件面板，并在聊天中提供一键胶囊按钮以便在侧边面板中打开（切换）它们。当运行中的 UI 插件面板对用户正在进行的操作有所帮助，或在用户启用新的 UI 插件面板且需要便捷快捷方式打开它时使用"
            ]
        },
        {
            source: 'mcp-app-development',
            display: "MCP 应用开发",
            descriptions: [
                "Build, package, and debug MCP Apps for Antigravity: MCP server tools whose results render as interactive UI in the conversation, in the side pane, or full-page from the sidebar. Use when adding a UI to an MCP tool, building or theming the app itself, packaging it as a plugin, or debugging an app that doesn't render or behave as expected.",
                "Build, package, and debug MCP Apps for Antigravity: MCP server tools whose results render as interactive UI in the conversation, in the side pane, or full-page from the sidebar.",
                "为 Antigravity 构建、打包和调试 MCP 应用: 其结果可在对话中、侧边面板或从侧边栏以全页形式呈现为交互式界面的 MCP 服务器工具. 当向 MCP 工具添加界面、构建或设置应用主题、将其打包为插件，或调试无法按预期渲染或运行的应用时使用.",
                "为 Antigravity 构建、打包和调试 MCP 应用：其结果可在对话中、侧边面板或从侧边栏以全页形式呈现为交互式界面的 MCP 服务器工具。当向 MCP 工具添加界面、构建或设置应用主题、将其打包为插件，或调试无法按预期渲染或运行的应用时使用"
            ]
        },
        {
            source: 'sync-marketplace-plugins',
            display: "同步插件市场",
            descriptions: [
                "Sync, audit, and diff official Antigravity Marketplace plugins from the local cache (~/.gemini/antigravity/cache/marketplaces/antigravity-plugins-official/) against dicts/marketplace_plugins.json. Use this skill whenever an Antigravity version upgrade occurs, or when the user requests updating, auditing, or cleaning plugin marketplace translations.",
                "Sync, audit, and diff official Antigravity Marketplace plugins from the local cache",
                "同步、审计并比对官方 Antigravity 插件市场插件与插件市场专用词典。在 Antigravity 版本升级或需要更新、审计及清理插件市场汉化文案时使用此技能。",
                "同步、审计并比对官方 Antigravity 插件市场插件与插件市场专用词典",
                "从本地缓存同步、审计并比对官方 Antigravity 插件市场插件",
                "同步官方 Antigravity 插件市场本地缓存并进行审计与比对",
                "同步、审计并比对官方 Antigravity 插件市场本地缓存"
            ]
        },
        {
            source: 'research',
            display: "调研",
            descriptions: [
                "Research subagent with read-only tools for exploring the codebase, searching the web, and reading files. Delegate to this agent when you need to run a task in a separate conversation context but with the same capabilities as the current agent, when a research task requires many search and file-reading steps that would clutter your context, or when you need a broad survey of the codebase or documentation. Prefer doing research yourself for quick, targeted lookups.",
                "Research subagent with read-only tools for exploring the codebase, searching the web, and reading files.",
                "具备只读工具的调研子智能体，用于探索代码库、搜索网络和阅读文件。当您需要在独立的会话上下文中运行具有与当前智能体相同能力的任务、研究任务需要执行大量会使上下文变得混乱的搜索与文件读取步骤，或需要对代码库或文档进行广泛调研时，请委托给该智能体。对于快速、有针对性的查询，建议由主智能体自行完成",
                "具备只读工具的调研型子智能体，用于探索代码库、搜索网络和阅读文件"
            ]
        },
        {
            source: 'gcalendar',
            display: "Google 日历",
            descriptions: [
                "Read, create, and manage Google Calendar events. Use when the user shares a calendar.google.com URL, asks what is on their schedule, wants an event found, created, updated, deleted, or moved, wants to RSVP, wants free/busy or scheduling conflicts checked before proposing a time, wants focus time or an out-of-office block created, wants an event quick-added from a phrase or imported from an ICS file, or wants to know where someone is working from and which timezone they are in. Don't use for Gmail, Chat, or Tasks.",
                "Check availability, schedule events, and RSVP.",
                "Run your Google Calendar. Find a time that works for everyone, send invites, block focus time, and get briefed on your day with any conflicts flagged.",
                "读取、创建并管理 Google 日历日程. 当用户分享 calendar.google.com 链接、询问日程安排、需要查找、创建、更新、删除或移动日程、回复邀请、在提议时间前检查空闲/忙碌或日程冲突、创建专注时间或不在办公室状态块、通过短语快速添加日程或从 ICS 文件导入，或需要了解某人的工作地点及所在时区时使用. 请勿用于 Gmail、Chat 或 Google 任务.",
                "读取、创建并管理 Google 日历日程。当用户分享 calendar.google.com 链接、询问日程安排、需要查找、创建、更新、删除或移动日程、回复邀请、在提议时间前检查空闲/忙碌或日程冲突、创建专注时间或不在办公室状态块、通过短语快速添加日程或从 ICS 文件导入，或需要了解某人的工作地点及所在时区时使用。请勿用于 Gmail、Chat 或 Google 任务",
                "查看空闲情况、安排活动并回复邀请.",
                "查看空闲状态、安排日程并回复邀请.",
                "运行您的 Google Calendar。找到适合每个人的时间、发送邀请、锁定专注时间，并在标记任何冲突的情况下了解您一天的安排",
                "管理您的 Google Calendar。查找适合所有人的时间、发送邀请、预留专注时间，并获取每日日程简报及冲突提醒"
            ]
        },
        {
            source: 'gdocs',
            display: "Google 文档",
            descriptions: [
                "Read, create, edit, and manage Google Docs. Use when the user shares a docs.google.com URL, asks to summarize or extract content from a doc, wants a doc drafted, edited, formatted, or commented on, wants tables, images, or smart chips inserted, wants markdown imported or synchronized with a doc, or wants a doc exported. Requires a known document ID — to find documents, use the gdrive skill from the Google Drive plugin; if it isn't installed, ask the user for the doc link. Don't use for Google Sheets, Slides, or Drive file management.",
                "Read, draft, and edit docs.",
                "Read and write your Google Docs. Summarize any doc from its link, draft proposals and announcements in a new doc, and reply to and resolve open comments.",
                "读取、创建、编辑并管理 Google 文档. 当用户分享 docs.google.com 链接、要求总结或提取文档内容、起草、编辑、排版或评论文档、插入表格、图片或智能画布卡片、导入或同步 Markdown 到文档，或导出文档时使用. 需要已知的文档 ID —— 如需查找文档，请使用 Google Drive 插件中的 gdrive 技能; 若尚未安装，请向用户索取文档链接. 请勿用于 Google 表格、幻灯片或云端硬盘文件管理.",
                "读取、创建、编辑并管理 Google 文档。当用户分享 docs.google.com 链接、要求总结或提取文档内容、起草、编辑、排版或评论文档、插入表格、图片或智能画布卡片、导入或同步 Markdown 到文档，或导出文档时使用。需要已知的文档 ID —— 如需查找文档，请使用 Google Drive 插件中的 gdrive 技能；若尚未安装，请向用户索取文档链接。请勿用于 Google 表格、幻灯片或云端硬盘文件管理",
                "读取、起草和编辑文档.",
                "阅读、起草和编辑文档.",
                "读写您的 Google Docs. 通过链接总结任意文档，在新文档中起草提案与公告，以及回复并解决未处理的评论.",
                "阅读并编写您的 Google Docs. 通过链接总结任何文档、在新建文档中起草方案和公告，并回复和解决未结评论."
            ]
        },
        {
            source: 'gdrive',
            display: "Google 云端硬盘",
            descriptions: [
                "Browse, search, and manage Google Drive files and folders. Use when the user shares a drive.google.com URL, asks what is in a folder, wants a file found, downloaded, uploaded, updated in place, moved, copied, or renamed, wants a Google file exported to PDF, Markdown, or CSV, wants comments read or added, wants sharing and permissions checked or changed, or wants Drive activity watched. Don't use for editing the contents of a Doc, Sheet, or Slides deck.",
                "Search, upload, download, and share files.",
                "Find and organize your Google Drive. Search across your files, tidy up folders, share them with the right people, and download or export them as PDF, CSV, or Markdown.",
                "浏览、搜索并管理 Google 云端硬盘文件和文件夹. 当用户分享 drive.google.com 链接、询问文件夹中的内容、需要查找、下载、上传、就地更新、移动、复制或重命名文件、将 Google 文件导出为 PDF、Markdown 或 CSV、读取或添加评论、检查或更改共享权限，或监控云端硬盘动态时使用. 请勿用于编辑文档、表格或幻灯片的内容.",
                "浏览、搜索并管理 Google 云端硬盘文件和文件夹。当用户分享 drive.google.com 链接、询问文件夹中的内容、需要查找、下载、上传、就地更新、移动、复制或重命名文件、将 Google 文件导出为 PDF、Markdown 或 CSV、读取或添加评论、检查或更改共享权限，或监控云端硬盘动态时使用。请勿用于编辑文档、表格或幻灯片的内容",
                "搜索、上传、下载和共享文件.",
                "查找并整理您的 Google Drive。跨文件进行搜索、整理文件夹、与合适的人共享，并将其下载或导出为 PDF、CSV 或 Markdown",
                "查找并整理您的 Google Drive。跨文件搜索、整理文件夹、与合适的人员共享，以及将文件下载或导出为 PDF、CSV 或 Markdown"
            ]
        },
        {
            source: 'gmail',
            display: "Gmail",
            descriptions: [
                "Read, search, send, and manage Gmail messages, drafts, labels, and emoji reactions using a Go CLI. Use when reading emails, searching inbox, sending messages, reacting to messages with emoji, managing drafts, forwarding, checking vacation responder, managing labels, downloading attachments, or decoding \`mail.google.com\` Web UI URLs. Don't use for Google Chat messages or Calendar invites.",
                "Read, search, send, and manage Gmail messages, drafts, labels, and emoji reactions using a Go CLI. Use when reading emails, searching inbox, sending messages, reacting to messages with emoji, managing drafts, forwarding, checking vacation responder, managing labels, downloading attachments, or decoding mail.google.com Web UI URLs. Don't use for Google Chat messages or Calendar invites.",
                "Search, read, draft, and send emails in Gmail.",
                "Run your Gmail inbox. Search and summarize threads, draft replies, organize labels, and send messages with your approval.",
                "使用 Go CLI 读取、搜索、发送和管理 Gmail 邮件、草稿、标签及表情符号回应. 在阅读邮件、搜索收件箱、发送邮件、使用表情符号回应邮件、管理草稿、转发、检查自动休假回复、管理标签、下载附件或解码 \`mail.google.com\` Web 界面 URL 时使用. 请勿用于 Google Chat 消息或日历邀请.",
                "使用 Go CLI 读取、搜索、发送和管理 Gmail 邮件、草稿、标签及表情符号回应. 在阅读邮件、搜索收件箱、发送邮件、使用表情符号回应邮件、管理草稿、转发、检查自动休假回复、管理标签、下载附件或解码 mail.google.com Web 界面 URL 时使用. 请勿用于 Google Chat 消息或日历邀请.",
                "使用 Go CLI 读取、搜索、发送和管理 Gmail 邮件、草稿、标签及表情符号回应。",
                "在 Gmail 中搜索、阅读、起草并发送电子邮件.",
                "管理您的 Gmail 收件箱. 搜索并总结邮件会话、起草回复、整理标签，并在您批准后发送邮件."
            ]
        },
        {
            source: 'gsheets',
            display: "Google 表格",
            descriptions: [
                "Read, write, format, and manage Google Sheets. Use when the user shares a sheets.google.com or docs.google.com/spreadsheets URL, asks to read or summarize spreadsheet data, wants cells written, formatted, sorted, merged, or validated, wants rows/columns inserted or deleted, wants charts, pivot tables, or tables added, wants CSV imported, or wants a spreadsheet created, copied, shared, or exported. Don't use for Google Docs, Slides, or Drive file management.",
                "Read, write, and format spreadsheets.",
                "Read, write, and format your Google Sheets. Fill in formulas, sort and clean columns, import CSVs, build charts and pivot tables, and export the result.",
                "读取、编写、格式化并管理 Google 表格. 当用户分享 sheets.google.com 或 docs.google.com/spreadsheets 链接、要求读取或总结电子表格数据、需要写入、格式化、排序、合并或验证单元格、插入或删除行/列、添加图表、数据透视表或表格、导入 CSV，或创建、复制、共享或导出电子表格时使用. 请勿用于 Google 文档、幻灯片或云端硬盘文件管理.",
                "读取、编写、格式化并管理 Google 表格。当用户分享 sheets.google.com 或 docs.google.com/spreadsheets 链接、要求读取或总结电子表格数据、需要写入、格式化、排序、合并或验证单元格、插入或删除行/列、添加图表、数据透视表或表格、导入 CSV，或创建、复制、共享或导出电子表格时使用。请勿用于 Google 文档、幻灯片或云端硬盘文件管理",
                "读取、编写和格式化电子表格.",
                "阅读、编写和格式化电子表格.",
                "读写并格式化您的 Google Sheets。填充公式、排序和清理列、导入 CSV、构建图表与数据透视表，并导出结果",
                "阅读、编写和格式化您的 Google Sheets。填充公式、对列进行排序和清洗、导入 CSV、构建图表和数据透视表，并导出结果"
            ]
        },
        {
            source: 'gslides',
            display: "Google 幻灯片",
            descriptions: [
                "Read, create, and edit Google Slides presentations. Use when creating presentations, when the user shares a slides.google.com URL, asks to summarize or extract content from a deck, wants slides drafted or updated, or wants a presentation exported. Don't use for Google Docs, Sheets, or Drive file management.",
                "Read, edit, and export presentations.",
                "Build and polish your Google Slides. Turn notes into a deck, add slides, images, and speaker notes, and export the result to PDF or PowerPoint.",
                "读取、创建并编辑 Google 幻灯片演示文稿. 在创建演示文稿、用户分享 slides.google.com 链接、要求总结或提取演示文稿内容、起草或更新幻灯片，或导出演示文稿时使用. 请勿用于 Google 文档、表格或云端硬盘文件管理.",
                "读取、创建并编辑 Google 幻灯片演示文稿。在创建演示文稿、用户分享 slides.google.com 链接、要求总结或提取演示文稿内容、起草或更新幻灯片，或导出演示文稿时使用。请勿用于 Google 文档、表格或云端硬盘文件管理",
                "读取、编辑和导出演示文稿.",
                "阅读、编辑和导出演示文稿.",
                "构建并润色您的 Google Slides。将笔记转化为演示文稿，添加幻灯片、图片和演讲者备注，并将结果导出为 PDF 或 PowerPoint",
                "构建并润色您的 Google Slides。将笔记整理成演示文稿、添加幻灯片、图片和演讲者备注，并将结果导出为 PDF 或 PowerPoint"
            ]
        },
        {
            source: 'swarm',
            display: "蜂群协作",
            descriptions: [
                "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board. Use when the work splits into pieces that can be done at the same time, or when a second pair of eyes should check the first pair's work.",
                "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task",
                "(预览且配额消耗较高) 运行蜂群协作: 多个智能体各自在独立会话中并行处理同一任务，并通过共享消息板协同配合. 当工作可拆分为可同时推进的多个部分，或需要引入独立第二视角复核把关先前工作成果时使用.",
                "(预览且配额消耗较高) 运行蜂群协作: 多个智能体各自在独立会话中并行处理同一任务"
            ]
        },
        {
            source: 'swarm_monitor',
            display: "蜂群监控",
            descriptions: [
                "ONLY for the native-swarm worker whose brief says it is the monitor. On a timer, it checks whether the whole swarm has stalled and calls on the one member who can unstick it. Coordinators and other workers: do not load this.",
                "ONLY for the native-swarm worker whose brief says it is the monitor.",
                "仅限任务简报中指定为监控员的原生蜂群工作节点使用. 它会按定时器检查整个蜂群是否处于停滞状态，并唤醒唯一能推动进展的成员打破僵局. 协调者及其他工作节点: 请勿加载此技能.",
                "仅限任务简报中指定为监控员的原生蜂群工作节点使用."
            ]
        }
    ];

    const SKILL_PICKER_BY_SOURCE = new Map(SKILL_PICKER_DISPLAY_ENTRIES.map(entry => [entry.source, entry]));

    function getSkillPickerDisplayEntry(textNodes) {
        const values = textNodes.map(textNode => norm(textNode.nodeValue));
        return SKILL_PICKER_DISPLAY_ENTRIES.find(entry => {
            const hasName = values.includes(entry.source) || values.includes(entry.display);
            const hasDescription = entry.descriptions.some(description => {
                return values.some(value => value === description || value.includes(description));
            });
            return hasName && hasDescription;
        }) || null;
    }

    function translateSkillPickerEntry(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        if (element.hasAttribute(SKIP_TRANSLATION_ATTR)) return false;
        if (BLOCKED_TEST_IDS.has(element.getAttribute('data-testid'))) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length < 2) return false;
        const entry = getSkillPickerDisplayEntry(textNodes);
        if (!entry) return false;

        if (Array.from(element.children || []).some(child => {
            return !!getSkillPickerDisplayEntry(collectTextNodes(child));
        })) return false;

        let changed = false;
        const nameNode = textNodes.find(textNode => {
            const v = norm(textNode.nodeValue);
            return v === entry.source || v === entry.display;
        });
        if (nameNode && norm(nameNode.nodeValue) === entry.source) {
            if (replaceTextNode(nameNode, entry.display)) changed = true;
        }

        for (const tn of textNodes) {
            if (tn === nameNode) continue;
            const rawVal = norm(tn.nodeValue);
            if (!rawVal || rawVal.length < 4) continue;
            const trans = map.get(rawVal) || lowerMap.get(rawVal.toLowerCase());
            if (trans && replaceTextNode(tn, trans)) {
                changed = true;
            }
        }

        return changed;
    }

    function translateSkillPickerNameTextNode(node, value) {
        const normalized = norm(value);
        if (!SKILL_PICKER_BY_SOURCE.has(normalized)) return false;

        // React can replace only the skill-name text node after the row was
        // translated. The exact-name prefilter keeps this ancestor walk narrow.
        let current = node.parentElement;
        for (let depth = 0; current && depth < 4; depth++) {
            if (translateSkillPickerEntry(current)) return true;
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    function translateUsedSkillNameTextNode(node, value) {
        const normalized = norm(value);
        const entry = SKILL_PICKER_BY_SOURCE.get(normalized);
        if (!entry) return false;

        let current = node.parentElement;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            const text = getBoundedTextContent(current, 160, 2500);
            if (text === null) break;
            if (/(?:Skills?\\s+Used|已使用的技能)/i.test(text)) {
                return replaceTextNode(node, entry.display);
            }
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return false;
    }

    function translateAgentLoadingStatus(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        if (element.getAttribute('data-testid') !== 'agent-loading') return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0 || textNodes.some(textNode => isInBlockedZone(textNode))) return false;
        const prefixNode = textNodes.find(textNode => /^(?:Working|处理中|工作中)$/i.test(norm(textNode.nodeValue)));
        if (!prefixNode || norm(prefixNode.nodeValue) === "工作中") return false;
        return replaceTextNode(prefixNode, (prefixNode.nodeValue || '').replace(/Working|处理中/i, "工作中"));
    }

    function translateWorkingStatusContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        if (element.getAttribute('data-testid') === 'agent-loading') return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0 || textNodes.some(textNode => isInBlockedZone(textNode))) return false;
        const original = textNodes.map(textNode => textNode.nodeValue || '').join('');
        const translated = getWorkingStatusTranslation(original);
        if (!translated || norm(original) === translated) return false;

        if (Array.from(element.children || []).some(child => {
            return !!getWorkingStatusTranslation(child.textContent || '');
        })) return false;

        const workingIndex = textNodes.findIndex(textNode => /Working|处理中|工作中/i.test(textNode.nodeValue || ''));
        if (workingIndex < 0) return false;
        for (let i = 0; i < textNodes.length; i++) {
            replaceTextNode(textNodes[i], i === workingIndex ? translated : '');
        }
        return true;
    }

    function translateCompactCountLabelContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0) return false;
        const original = norm(textNodes.map(textNode => textNode.nodeValue || '').join(''));
        const translated = getCompactCountLabelTranslation(original);
        if (!translated || translated === original) return false;

        const isFoldButton = /^(\\+)?\\s*\\d+\\s+more\\s+lines?$/i.test(original);
        if (!isFoldButton && (isInBlockedZone(element) || textNodes.some(textNode => isInBlockedZone(textNode)))) return false;

        if (Array.from(element.children || []).some(child => {
            return !!getCompactCountLabelTranslation(child.textContent || '');
        })) return false;

        if (textNodes.length === 1) return replaceTextNode(textNodes[0], translated);

        const countIndex = textNodes.findIndex(textNode => /^\\s*\\d+\\s*$/.test(textNode.nodeValue || ''));
        if (countIndex < 0) {
            const seeAllMatch = original.match(/^(?:See all|显示全部|查看全部)\\s*[（(]\\s*(\\d+)\\s*[)）]$/i);
            if (seeAllMatch) {
                replaceTextNode(textNodes[0], "显示全部 (" + seeAllMatch[1] + ")");
                for (let i = 1; i < textNodes.length; i++) {
                    replaceTextNode(textNodes[i], '');
                }
                return true;
            }
            if (/^(?:Listed|列出了)\\s*\\d+/i.test(original)) {
                const countedTaskIndex = textNodes.findIndex(textNode => {
                    return /^(\\d+)\\s*(?:tasks?|个任务\\s*s?)(?:\\s*[>v›❯〉→∨˅⌄▼▽⋁↓])?$/i.test(norm(textNode.nodeValue));
                });
                if (countedTaskIndex > 0) {
                    const countedTaskMatch = norm(textNodes[countedTaskIndex].nodeValue).match(/^(\\d+)\\s*(?:tasks?|个任务\\s*s?)(?:\\s*([>v›❯〉→∨˅⌄▼▽⋁↓]))?$/i);
                    for (let i = 0; i < countedTaskIndex; i++) {
                        replaceTextNode(textNodes[i], i === countedTaskIndex - 1 ? "列出了 " : '');
                    }
                    replaceTextNode(textNodes[countedTaskIndex], countedTaskMatch[1] + " 个任务" + (countedTaskMatch[2] ? " " + countedTaskMatch[2] : ""));
                    for (let i = countedTaskIndex + 1; i < textNodes.length; i++) {
                        const trailingArrow = norm(textNodes[i].nodeValue).match(/^[>v›❯〉→∨˅⌄▼▽⋁↓]$/);
                        replaceTextNode(textNodes[i], trailingArrow ? textNodes[i].nodeValue : '');
                    }
                    return true;
                }
            }
            return false;
        }

        const count = (textNodes[countIndex].nodeValue || '').trim();
        const translatedCountIndex = translated.indexOf(count);
        if (translatedCountIndex < 0) return false;
        const prefix = translated.slice(0, translatedCountIndex);
        let suffix = translated.slice(translatedCountIndex + count.length);
        let trailingMarker = '';
        if (textNodes.length > countIndex + 2) {
            const markerMatch = suffix.match(/^(.*?)([）>v›❯〉→∨˅⌄▼▽⋁↓])$/);
            if (markerMatch) {
                suffix = markerMatch[1];
                trailingMarker = markerMatch[2];
            }
        }

        for (let i = 0; i < countIndex; i++) {
            replaceTextNode(textNodes[i], i === countIndex - 1 ? prefix : '');
        }
        replaceTextNode(textNodes[countIndex], count);
        for (let i = countIndex + 1; i < textNodes.length; i++) {
            let value = i === countIndex + 1 ? suffix : '';
            if (trailingMarker && i === textNodes.length - 1) value = trailingMarker;
            replaceTextNode(textNodes[i], value);
        }
        return true;
    }

    function translateQuotaNoticeContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0 || textNodes.some(textNode => isInBlockedZone(textNode))) return false;
        const original = norm(textNodes.map(textNode => textNode.nodeValue || '').join(''));
        const translated = getQuotaNoticeTranslation(original);
        if (!translated || translated === original) return false;

        if (Array.from(element.children || []).some(child => {
            return !!getQuotaNoticeTranslation(child.textContent || '');
        })) return false;

        if (textNodes.length === 1) return replaceTextNode(textNodes[0], translated);

        const durationIndex = textNodes.findIndex(textNode => {
            return !!getQuotaDurationTranslation(textNode.nodeValue || '');
        });
        if (durationIndex < 0) return false;

        const translatedDuration = getQuotaDurationTranslation(textNodes[durationIndex].nodeValue || '');
        const translatedDurationIndex = translated.indexOf(translatedDuration);
        if (translatedDurationIndex < 0) return false;
        const prefix = translated.slice(0, translatedDurationIndex);
        const suffix = translated.slice(translatedDurationIndex + translatedDuration.length);

        for (let i = 0; i < durationIndex; i++) {
            replaceTextNode(textNodes[i], i === durationIndex - 1 ? prefix : '');
        }
        replaceTextNode(textNodes[durationIndex], translatedDuration);
        for (let i = durationIndex + 1; i < textNodes.length; i++) {
            replaceTextNode(textNodes[i], i === durationIndex + 1 ? suffix : '');
        }
        return true;
    }

    function getArchivedConversationNoticeTranslation(value) {
        const noticePattern = /^(?:View|视图|查看)\\s*(?:an\\s+archived\\s+conversation|(?:an\\s+)?个?\\s*已归档(?:的)?(?:会话|对话))\\s*(?:in|，?请前往)\\s*(?:History|历史记录)[.。]?$/i;
        return noticePattern.test(norm(value)) ? "可在“历史记录”中查看已归档的会话" : null;
    }

    function translateArchivedConversationNotice(element) {
        if (!element) return false;
        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;

        for (let depth = 0; current && depth < 7; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            if (current.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(current)) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }
            const bounded = getBoundedTextContent(current, 24, 160);
            if (bounded === null) break;
            if (!getArchivedConversationNoticeTranslation(bounded)) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }

            const historyElement = Array.from(current.querySelectorAll('*')).find(candidate => {
                return !isInBlockedZone(candidate) && /^(?:History|历史记录)[.。]?$/i.test(norm(candidate.textContent));
            });
            if (!historyElement) return false;

            const textNodes = collectTextNodes(current);
            const historyTextNodes = collectTextNodes(historyElement);
            if (textNodes.length === 0 || historyTextNodes.length === 0 || textNodes.some(textNode => isInBlockedZone(textNode))) return false;

            const firstHistoryIndex = textNodes.indexOf(historyTextNodes[0]);
            const lastHistoryIndex = textNodes.indexOf(historyTextNodes[historyTextNodes.length - 1]);
            if (firstHistoryIndex <= 0 || lastHistoryIndex < firstHistoryIndex) return false;

            const prefixNodes = textNodes.slice(0, firstHistoryIndex);
            const suffixNodes = textNodes.slice(lastHistoryIndex + 1);
            replaceTextNode(prefixNodes[0], "可在");
            for (let i = 1; i < prefixNodes.length; i++) replaceTextNode(prefixNodes[i], '');
            replaceTextNode(historyTextNodes[0], "历史记录");
            for (let i = 1; i < historyTextNodes.length; i++) replaceTextNode(historyTextNodes[i], '');

            if (suffixNodes.length > 0) {
                replaceTextNode(suffixNodes[0], "中查看已归档的会话");
                for (let i = 1; i < suffixNodes.length; i++) replaceTextNode(suffixNodes[i], '');
            } else {
                historyElement.parentNode.insertBefore(document.createTextNode("中查看已归档的会话"), historyElement.nextSibling);
            }
            return true;
        }
        return false;
    }

    function translateInputDisabledNotice(element) {
        if (!element) return false;
        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;

        for (let depth = 0; current && depth < 7; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            if (current.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(current)) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }

            const bounded = getBoundedTextContent(current, 36, 400);
            if (bounded === null) break;
            const rawText = norm(bounded);
            if (!/(?:Input disabled because|输入已禁用[，,]因为)/i.test(rawText) ||
                !/(?:does not exist|Create the folder in this|不存在.*在此)/i.test(rawText)) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }

            if (rawText.includes("输入已禁用，因为") && rawText.includes("中创建该文件夹")) {
                return true;
            }

            const projectElement = Array.from(current.querySelectorAll('*')).find(candidate => {
                return !isInBlockedZone(candidate) && /^(?:project|项目)[.。]?$/i.test(norm(candidate.textContent));
            });
            if (!projectElement) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }

            const textNodes = collectTextNodes(current);
            const projectTextNodes = collectTextNodes(projectElement);
            if (textNodes.length === 0 || projectTextNodes.length === 0 || textNodes.some(tn => isInBlockedZone(tn))) {
                return false;
            }

            const firstProjectIndex = textNodes.indexOf(projectTextNodes[0]);
            const lastProjectIndex = textNodes.indexOf(projectTextNodes[projectTextNodes.length - 1]);
            if (firstProjectIndex <= 0 || lastProjectIndex < firstProjectIndex) {
                return false;
            }

            const prefixIndex = textNodes.findIndex((tn, idx) => {
                return idx < firstProjectIndex && /(?:Input disabled because|输入已禁用[，,]因为)/i.test(tn.nodeValue || '');
            });
            if (prefixIndex < 0) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }

            const middleNodes = [];
            for (let i = prefixIndex + 1; i < firstProjectIndex; i++) {
                const val = textNodes[i].nodeValue || '';
                if (/(?:does not exist|Create the folder in this|不存在|请在此)/i.test(val)) {
                    middleNodes.push(textNodes[i]);
                }
            }
            if (middleNodes.length === 0) {
                current = current.parentElement || (current.parentNode && current.parentNode.host);
                continue;
            }

            replaceTextNode(textNodes[prefixIndex], "输入已禁用，因为 ");

            replaceTextNode(middleNodes[0], " 不存在. 请在此");
            for (let i = 1; i < middleNodes.length; i++) {
                replaceTextNode(middleNodes[i], '');
            }

            replaceTextNode(projectTextNodes[0], "项目");
            for (let i = 1; i < projectTextNodes.length; i++) {
                replaceTextNode(projectTextNodes[i], '');
            }

            const suffixNodes = textNodes.slice(lastProjectIndex + 1);
            if (suffixNodes.length > 0) {
                replaceTextNode(suffixNodes[0], "中创建该文件夹");
                for (let i = 1; i < suffixNodes.length; i++) {
                    replaceTextNode(suffixNodes[i], '');
                }
            } else {
                const suffixNode = document.createTextNode("中创建该文件夹");
                translatedValues.set(suffixNode, "中创建该文件夹");
                projectElement.parentNode.insertBefore(suffixNode, projectElement.nextSibling);
            }
            return true;
        }
        return false;
    }

    function translateDuplicateProjectInlineWarning(element) {
        if (!element) return false;
        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;

        for (let depth = 0; current && depth < 4; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(current)) {
                current = current.parentElement;
                continue;
            }

            const bounded = getBoundedTextContent(current, 16, 160);
            if (!bounded) break;
            const rawText = norm(bounded);
            if (!/(?:with the same folders? exists|A similar.*exists|已存在包含相同文件夹|已存在类似)/i.test(rawText)) {
                current = current.parentElement;
                continue;
            }

            if (rawText.includes("已存在包含相同文件夹") || rawText.includes("已存在类似")) {
                return true;
            }

            const projectBtn = Array.from(current.querySelectorAll("button")).find(btn => {
                return !isInBlockedZone(btn) && /^(?:project|项目)$/i.test(norm(btn.textContent));
            });
            if (!projectBtn) {
                current = current.parentElement;
                continue;
            }

            const prefixSpan = projectBtn.previousElementSibling;
            const suffixSpan = projectBtn.nextElementSibling;
            if (!prefixSpan || !suffixSpan) {
                current = current.parentElement;
                continue;
            }

            const prefixText = norm(prefixSpan.textContent);
            const suffixText = norm(suffixSpan.textContent);

            const isSimilar = /similar/i.test(prefixText) || (/exists/i.test(suffixText) && !/folder/i.test(suffixText));
            const isMulti = /folders/i.test(suffixText);

            const newPrefix = isSimilar
                ? "已存在类似的 "
                : (isMulti ? "已存在包含相同文件夹组合的 " : "已存在包含相同文件夹的 ");

            const prefixNodes = collectTextNodes(prefixSpan);
            if (prefixNodes.length > 0) {
                replaceTextNode(prefixNodes[0], newPrefix);
                for (let i = 1; i < prefixNodes.length; i++) replaceTextNode(prefixNodes[i], "");
            }

            const btnNodes = collectTextNodes(projectBtn);
            if (btnNodes.length > 0) {
                replaceTextNode(btnNodes[0], "项目");
                for (let i = 1; i < btnNodes.length; i++) replaceTextNode(btnNodes[i], "");
            }

            const suffixNodes = collectTextNodes(suffixSpan);
            for (let i = 0; i < suffixNodes.length; i++) {
                replaceTextNode(suffixNodes[i], "");
            }

            return true;
        }
        return false;
    }

    function translateDuplicateProjectModalNotice(element) {
        if (!element) return false;
        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;

        for (let depth = 0; current && depth < 5; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            if (current.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(current)) {
                current = current.parentElement;
                continue;
            }

            const bounded = getBoundedTextContent(current, 64, 500);
            if (bounded === null) break;
            const rawText = norm(bounded);
            if (!/(?:already exists for this (?:folder|combination of folders)|已存在于此文件夹中|已存在于这些文件夹组合中)/i.test(rawText) ||
                !/(?:Would you like to continue using it or make a new one\\?|您是否希望继续使用该项目)/i.test(rawText)) {
                current = current.parentElement;
                continue;
            }

            let noticeContainer = current;
            if (current.querySelector("button")) {
                const candidate = Array.from(current.querySelectorAll("div, p")).find(child => {
                    if (child.querySelector("button")) return false;
                    const childText = norm(child.textContent);
                    return /(?:already exists for this (?:folder|combination of folders)|已存在于此文件夹中|已存在于这些文件夹组合中)/i.test(childText) &&
                           /(?:Would you like to continue using it or make a new one\\?|您是否希望继续使用该项目)/i.test(childText);
                });
                if (candidate) {
                    noticeContainer = candidate;
                } else {
                    current = current.parentElement;
                    continue;
                }
            }

            const noticeText = norm(noticeContainer.textContent);
            if (noticeText.includes("已存在于此文件夹中") || noticeText.includes("已存在于这些文件夹组合中")) {
                return true;
            }

            const spans = Array.from(noticeContainer.querySelectorAll("span")).filter(s => !isInBlockedZone(s));
            if (spans.length === 0) {
                current = current.parentElement;
                continue;
            }

            const nameSpan = spans[0];
            const allTextNodes = collectTextNodes(noticeContainer);
            const nameTextNodes = collectTextNodes(nameSpan);
            if (allTextNodes.length === 0 || nameTextNodes.length === 0) {
                current = current.parentElement;
                continue;
            }

            const firstNameIndex = allTextNodes.indexOf(nameTextNodes[0]);
            const lastNameIndex = allTextNodes.indexOf(nameTextNodes[nameTextNodes.length - 1]);
            if (firstNameIndex <= 0 || lastNameIndex < firstNameIndex) {
                current = current.parentElement;
                continue;
            }

            const isMulti = /combination of folders/i.test(noticeText);
            const suffixText = isMulti
                ? " 已存在于这些文件夹组合中. 您是否希望继续使用该项目或创建一个新项目?"
                : " 已存在于此文件夹中. 您是否希望继续使用该项目或创建一个新项目?";

            const beforeNodes = allTextNodes.slice(0, firstNameIndex);
            replaceTextNode(beforeNodes[0], "项目 ");
            for (let i = 1; i < beforeNodes.length; i++) {
                replaceTextNode(beforeNodes[i], "");
            }

            const afterNodes = allTextNodes.slice(lastNameIndex + 1);
            if (afterNodes.length > 0) {
                replaceTextNode(afterNodes[0], suffixText);
                for (let i = 1; i < afterNodes.length; i++) {
                    replaceTextNode(afterNodes[i], "");
                }
            }

            return true;
        }
        return false;
    }

    function translateShowMoreStatus(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const match = norm(element.textContent).match(/^Show\\s+(\\d+)\\s+more(?:\\.\\.\\.|…)?$/i);
        if (!match) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0) return false;
        replaceTextNode(textNodes[0], "显示另外 " + match[1] + " 个...");
        for (let i = 1; i < textNodes.length; i++) replaceTextNode(textNodes[i], '');
        return true;
    }

    function getBaselineQuotaRefreshTranslation(value) {
        const match = norm(value).match(/^Your plan(?:'s|’s) baseline quota will refresh on\\s+(.+?)[.。]$/i);
        if (!match) return null;

        let refreshTime = match[1].trim();
        if (/^\\d+$/.test(refreshTime)) return null;
        const strayPrefix = refreshTime.match(/^\\d+\\.\\s+(\\d{2}\\/\\d{1,2}\\/\\d{1,2}\\s+\\d{1,2}:\\d{2}:\\d{2})$/);
        if (strayPrefix) refreshTime = strayPrefix[1];

        return "您当前计划的基础配额将于 " + refreshTime + " 刷新";
    }

    function replaceTextRange(textNodes, start, end, value) {
        let offset = 0;
        let replaced = false;
        for (const textNode of textNodes) {
            const original = textNode.nodeValue || '';
            const nodeStart = offset;
            const nodeEnd = nodeStart + original.length;
            offset = nodeEnd;

            if (nodeEnd <= start || nodeStart >= end) continue;

            const before = start > nodeStart ? original.slice(0, start - nodeStart) : '';
            const after = end < nodeEnd ? original.slice(end - nodeStart) : '';
            if (!replaced) {
                replaceTextNode(textNode, before + value);
                replaced = true;
                if (after && textNode.parentNode) {
                    textNode.parentNode.insertBefore(document.createTextNode(after), textNode.nextSibling);
                }
            } else {
                if (after) {
                    translatedValues.delete(textNode);
                    textNode.nodeValue = after;
                } else {
                    replaceTextNode(textNode, '');
                }
            }
        }
        return replaced;
    }

    function translateBaselineQuotaNotice(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        if (Array.from(element.children || []).some(child => /Your plan(?:'s|’s) baseline quota will refresh on/i.test(child.textContent || ''))) {
            return false;
        }
        const textNodes = collectTextNodes(element).filter(textNode => !isInBlockedZone(textNode));
        if (textNodes.length === 0) return false;

        const text = textNodes.map(textNode => textNode.nodeValue || '').join('');
        const match = text.match(/Your plan(?:'s|’s) baseline quota will refresh on\\s+(.+?)\\.(?=\\s*(?:To continue using this model now, enable AI Credit overages\\.|You can upgrade to a Google AI Ultra plan to receive higher rate limits\\.|View plans?\\.?|$))/i);
        if (!match || typeof match.index !== 'number') return false;

        const translated = getBaselineQuotaRefreshTranslation(match[0]);
        if (!translated) return false;
        return replaceTextRange(textNodes, match.index, match.index + match[0].length, translated);
    }

    function getAgentSourceDisplayName(value) {
        const normalized = norm(value);
        if (/^browser$/i.test(normalized)) return "浏览器";
        if (/^(?:Root|Main)\\s+Agent$/i.test(normalized)) return "主智能体";
        return normalized;
    }

    const SUBAGENT_STATUS_PREFIX_RE = /^(?:Found\\s|Killed\\s|已中止\\s|Message\\s|Error\\s+from\\s|Timed\\s|Messaged\\s|\\d+\\s|Goals?\\s|View\\s|Question\\s|Side\\s+question\\s|Asked\\s)/i;
    function getDynamicSubagentStatusTranslation(value) {
        const normalized = norm(value);
        if (!normalized || !SUBAGENT_STATUS_PREFIX_RE.test(normalized)) return null;
        let match = normalized.match(/^Found\\s+(\\d+)\\s+subagents?(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "找到 " + match[1] + " 个子智能体" + (match[2] ? " " + match[2] : "");

        match = normalized.match(/^Found\\s+(?:Subagents?|子智能体)$/i);
        if (match) return "已找到子智能体";

        match = normalized.match(/^Found\\s+(?:Browsers?|浏览器)(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "已找到浏览器" + (match[1] ? " " + match[1] : "");

        match = normalized.match(/^(?:Killed|已中止)\\s+(\\d+)\\s+subagents?(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "已中止 " + match[1] + " 个子智能体" + (match[2] ? " " + match[2] : "");

        match = normalized.match(/^Message\\s+from\\s+(?:Root\\s+Agent|主智能体)(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "来自主智能体的消息" + (match[1] ? " " + match[1] : "");

        match = normalized.match(/^Error\\s+from\\s+(.+?)\\s+\\(([^()]+)\\)(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "来自" + getAgentSourceDisplayName(match[1]) + "（" + match[2] + "）的错误" + (match[3] ? " " + match[3] : "");

        match = normalized.match(/^Error\\s+from\\s+\\(([^()]+)\\)(?:\\s*([>›❯〉→]))?$/i);
        if (match) {
            const displayName = getAgentSourceDisplayName(match[1]);
            const source = displayName === match[1] ? " " + match[1] + " " : displayName + "（" + match[1] + "）";
            return "来自" + source + "的错误" + (match[2] ? " " + match[2] : "");
        }

        match = normalized.match(/^Timed\\s+(\\d+)\\s+(seconds?|minutes?|hours?)(?:\\s*([>›❯〉→]))?$/i);
        if (match) {
            const unit = /^second/i.test(match[2]) ? "秒" : /^minute/i.test(match[2]) ? "分钟" : "小时";
            return "耗时 " + match[1] + " " + unit + (match[3] ? " " + match[3] : "");
        }

        match = normalized.match(/^Messaged\\s+Root\\s+Agent(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "已向主智能体发送消息" + (match[1] ? " " + match[1] : "");

        match = normalized.match(/^(\\d+)\\s+tasks?\\s+running,\\s*(\\d+)\\s+active\\s+goals?$/i);
        if (match) return match[1] + " 个任务正在运行，" + match[2] + " 个活跃目标";

        match = normalized.match(/^(\\d+)\\s+subagents?\\s*\\/\\s*tasks?\\s+running$/i);
        if (match) return match[1] + " 个子智能体/任务正在运行";

        match = normalized.match(/^(\\d+)\\s+active\\s+goals?$/i);
        if (match) return match[1] + " 个活跃目标";

        match = normalized.match(/^Goals?\\s+(\\d+)$/i);
        if (match) return "目标 " + match[1];

        match = normalized.match(/^(\\d+)\\s+(?:Side\\s+Questions?|个?侧边提问)(?:\\s*([>›❯〉→]))?$/i);
        if (match) return match[1] + " 个侧边提问" + (match[2] ? " " + match[2] : "");

        match = normalized.match(/^(\\d+)\\s+questions?$/i);
        if (match) return match[1] + " 个问题";

        match = normalized.match(/^View\\s+(\\d+)\\s+side\\s+questions?(?:\\s*([>›❯〉→]))?$/i);
        if (match) return "查看 " + match[1] + " 个侧边提问" + (match[2] ? " " + match[2] : "");

        match = normalized.match(/^Question\\s+(\\d+)\\s+of\\s+(\\d+)$/i);
        if (match) return "第 " + match[1] + " 个问题，共 " + match[2] + " 个";

        match = normalized.match(/^Side\\s+question\\s+failed:\\s*(.+)$/i);
        if (match) return "侧边提问失败：" + match[1];

        match = normalized.match(/^Side\\s+question\\s+answered\\.?$/i);
        if (match) return "侧边提问已回答";

        match = normalized.match(/^Asked\\s+(\\d+)\\s+questions?$/i);
        if (match) return "已询问 " + match[1] + " 个问题";

        match = normalized.match(/^(\\d+)\\s+subagents?\\s+(running|blocked|completed|failed)$/i);
        if (match) {
            const stateMap = {
                running: "正在运行",
                blocked: "已阻塞",
                completed: "已完成",
                failed: "已失败"
            };
            return match[1] + " 个子智能体" + stateMap[match[2].toLowerCase()];
        }
        return null;
    }

    function getBracketedTaskStatusTranslation(value) {
        const normalized = norm(value);
        const match = normalized.match(/^\\[(Completed|Blocked|Running|Failed|Stopped|In Progress|Cancelled|Canceled)\\](?:\\s+(.+))?$/i);
        if (!match) return null;

        const sourceStatus = match[1];
        const translatedStatus = map.get(sourceStatus)
            || lowerMap.get(sourceStatus.toLowerCase());
        if (!translatedStatus) return null;
        return "[" + translatedStatus + "]" + (match[2] ? " " + match[2] : "");
    }

    
    function getBulletedStatusTranslation(value) {
        if (!value) return null;
        const normalized = norm(value);
        const match = normalized.match(/^([●•·◦∙○]|\\u2022|\\u25CF|\\u25CB)\\s*(Running|Completed|Failed|Stopped|In Progress|Cancelled|Canceled|Scheduled|Pending|Paused|Idle|Blocked)\\b/i);
        if (!match) return null;
        const statusKey = match[2];
        const translatedStatus = map.get(statusKey) || lowerMap.get(statusKey.toLowerCase());
        if (!translatedStatus) return null;
        return match[1] + " " + translatedStatus;
    }

function getModelUnavailableRetryTranslation(value) {
        if (!value || typeof value !== 'string') return null;
        const valNorm = norm(value);
        if (!/^Model\\s+unavailable,\\s*retrying\\b/i.test(valNorm)) return null;
        const m = valNorm.match(/^Model\\s+unavailable,\\s*retrying(?:\\s+in\\s+(\\d+)s)?(?:\\s*\\(attempt\\s+(\\d+)\\/(\\d+)\\))?$/i);
        if (!m) return null;
        let res = m[1] ? "模型不可用，将在 " + m[1] + " 秒后重试" : "模型不可用，正在重试";
        if (m[2] && m[3]) {
            res += " (第 " + m[2] + "/" + m[3] + " 次尝试)";
        }
        return res;
    }

function getDynamicProductUiTranslation(value, node = null) {
        const normalized = norm(value);
        const sideOriginAttrTrans = translateSideQuestionOriginAttr(normalized, node);
        if (sideOriginAttrTrans) return sideOriginAttrTrans;
        const sideOriginTextTrans = getSideQuestionOriginTextNodeTranslation(node, normalized);
        if (sideOriginTextTrans) return sideOriginTextTrans;
        const retryTrans = getModelUnavailableRetryTranslation(normalized);
        if (retryTrans) return retryTrans;

        if (normalized === "Free" && node) {
            const hostEl = node.nodeType === 1 ? node : node.parentElement;
            if (hostEl && typeof hostEl.closest === "function" && hostEl.closest('[data-testid="context-usage-panel"]')) {
                return "可用空间";
            }
        }

        // Antigravity 2.43.0 将设置中 Models & Usage 拆分为独立 Models 与 Usage：
        // 插件 Markdown 文档标题内的 Usage 保留「使用方法」，设置导航/标题与配额场景统一译为「用量」。
        if (normalized === "Usage" && node) {
            const hostEl = node.nodeType === 1 ? node : node.parentElement;
            if (hostEl && typeof hostEl.closest === "function" &&
                hostEl.closest('h1, h2, h3, h4') &&
                hostEl.closest('.prose, .markdown-body, [class*="markdown"], [data-testid*="plugin-readme"]')) {
                return "使用方法";
            }
            return "用量";
        }

        let match = null;
        if (normalized.includes('terminal sandbox') || /terminal\\s+sandbox/i.test(normalized)) {
            match = normalized.match(/^(.+?)\\s+needs?\\s+the\\s+terminal\\s+sandbox,\\s*which\\s+isn't\\s+available\\s+on\\s+this\\s+host\\.$/i);
            if (match && match[1].length <= 80) {
                const modeMap = {
                    "request review": "请求审查",
                    "default": "默认",
                    "auto": "自动",
                    "turbo": "极速"
                };
                const parts = match[1].split(/\\s+and\\s+/i).map(p => modeMap[p.trim().toLowerCase()] || p.trim());
                return parts.join(" 和 ") + " 需要终端沙箱，但此主机上不可用.";
            }
        }

        match = normalized.match(/^Sign-ins\\s+to\\s+(.+?)\\s+are\\s+kept\\s+in\\s+the\\s+cloud\\s+with\\s+your\\s+account\\.$/i);
        if (match && match[1].length <= 160) {
            return "登录到 " + match[1] + " 的凭据将随您的账号保存在云端.";
        }

        match = normalized.match(/^Hi\\s+(.+?),\\s+what can we get done today\\?$/i);
        if (match) return "嗨 " + match[1] + "，今天我们可以完成些什么？";

        match = normalized.match(/^Your\\s+Plan:\\s*(.+)$/i);
        if (match && match[1].length <= 80) return "您的计划: " + match[1];

        match = normalized.match(/^Your\\s+(.+?)\\s+setting$/i);
        if (match && match[1].length <= 60 && !/[.,?!]/.test(match[1]) && (!node || !isContentBodyContainer(node))) {
            const rawScope = norm(match[1]);
            const dictScope = map.get(rawScope) || lowerMap.get(rawScope.toLowerCase());
            if (dictScope || /^[A-Z0-9]/.test(rawScope)) {
                const scopeTrans = dictScope || rawScope;
                if (/^[\\u4e00-\\u9fff]/.test(scopeTrans) && /[\\u4e00-\\u9fff]$/.test(scopeTrans)) {
                    return "您的" + scopeTrans + "设置";
                }
                return "您的 " + scopeTrans + " 设置";
            }
        }

        match = normalized.match(/^(Daily|Weekly|5-hour|Five Hour|\\d+[smhd])\\s+limit,\\s*(resets|refreshes)\\s+in\\s+(.+?)(?:(\\.))?$/i);
        if (match) {
            const rawWindow = match[1].trim();
            let limitLabel = "5 小时配额限制";
            const dynWindowMatch = rawWindow.match(/^(\\d+)([smhd])$/i);
            if (/^daily$/i.test(rawWindow)) {
                limitLabel = "每日配额限制";
            } else if (/^weekly$/i.test(rawWindow)) {
                limitLabel = "每周配额限制";
            } else if (dynWindowMatch) {
                const winUnitMap = { s: " 秒", m: " 分钟", h: " 小时", d: " 天" };
                limitLabel = dynWindowMatch[1] + winUnitMap[dynWindowMatch[2].toLowerCase()] + "配额限制";
            }
            const actionLabel = /^refreshes$/i.test(match[2]) ? "刷新" : "重置";
            const rest = norm(match[3]);
            const suffixDot = match[4] ? "." : "";
            if (/^<\\s*1\\s*m(?:in(?:ute)?)?$/i.test(rest) || /^less\\s+than\\s+(?:a|1)\\s+minute$/i.test(rest)) {
                return limitLabel + "，不足 1 分钟后" + actionLabel + suffixDot;
            }
            const durMatch = rest.match(/^(?:(\\d+)\\s*(?:d|days?))?\\s*,?\\s*(?:(\\d+)\\s*(?:h|hours?))?\\s*,?\\s*(?:(\\d+)\\s*(?:m|mins?|minutes?))?\\s*,?\\s*(?:(\\d+)\\s*(?:s|secs?|seconds?))?$/i);
            if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3] || durMatch[4])) {
                const parts = [];
                if (durMatch[1]) parts.push(durMatch[1] + " 天");
                if (durMatch[2]) parts.push(durMatch[2] + " 小时");
                if (durMatch[3]) parts.push(durMatch[3] + " 分钟");
                if (durMatch[4]) parts.push(durMatch[4] + " 秒");
                return limitLabel + "，" + parts.join(" ") + "后" + actionLabel + suffixDot;
            }
            return limitLabel + "，" + rest + " 后" + actionLabel + suffixDot;
        }

        match = normalized.match(/^Back\\s+to\\s+(.+)$/i);
        if (match && (!node || !isContentBodyContainer(node))) {
            const rawTarget = norm(match[1]);
            if (rawTarget && rawTarget.length <= 120) {
                const targetTrans = map.get(rawTarget) || lowerMap.get(rawTarget.toLowerCase()) || rawTarget;
                if (/^(?:Automations|History|Chat|Settings|Home)$/i.test(rawTarget) && /^[\\u4e00-\\u9fff]+$/.test(targetTrans)) {
                    return "返回" + targetTrans;
                }
                return "返回 " + targetTrans;
            }
        }

        match = normalized.match(/^(\\d+)\\s+on for this conversation$/i);
        if (match) return match[1] + " 个已为此会话开启";

        match = normalized.match(/^(\\d+)\\s+tools?$/i);
        if (match) return match[1] + " 个工具";

        match = normalized.match(/^(\\d+)\\s+Comments?$/i);
        if (match) return match[1] + " 条评论";

        if (/^No automations yet$/i.test(normalized)) return "暂无自动化任务";
        if (/^No runs yet$/i.test(normalized)) return "暂无运行记录";
        if (/^Runs$/i.test(normalized)) return "运行记录";
        if (/^Next\\s+run$/i.test(normalized)) return "下次运行";
        if (/^Last\\s+run$/i.test(normalized)) return "上次运行";
        if (/^Stop Editing$/i.test(normalized)) return "停止编辑";
        if (/^Reset\\s+to\\s+Defaults?$/i.test(normalized)) return "重置为默认值";
        if (/^Reset\\s+All\\s+to\\s+Defaults?$/i.test(normalized)) return "全部重置为默认值";
        if (/^Open\\s+In$/i.test(normalized)) return "打开方式";
        if (/^Open\\s+in$/i.test(normalized)) return "打开方式";
        match = normalized.match(/^Resolved\\s+"(.+)"$/);
        if (match && match[1].length <= 120) return '已解决 "' + match[1] + '"';
        match = normalized.match(/^Allowed\\s+in\\s+(.+)$/);
        if (match && match[1].length <= 100 && !/[.,?!]/.test(match[1])) return "已在 " + match[1] + " 中允许";
        if (/^Change(?:\.\.\.|…)$/i.test(normalized)) return "更改...";
        if (/^Press keys(?:\.\.\.|…)$/i.test(normalized)) return "按下按键...";
        if (/^Search Projects(?:\.\.\.|…)$/i.test(normalized)) return "搜索项目...";
        if (/^Search or enter a URL(?:\.\.\.|…)?$/i.test(normalized)) {
            return (normalized.includes("...") || normalized.includes("…")) ? "搜索或输入网址..." : "搜索或输入网址";
        }

        match = normalized.match(/^Use\\s+([A-Z][a-z]+)$/i);
        if (match) return "使用 " + match[1];

        match = normalized.match(/^Voice\\s+speed,\\s*([0-9.]+x)$/i);
        if (match) return "语速，" + match[1];

        match = normalized.match(/^Started\\s+voice\\s+chat\\s*[·•]\\s*(.+)$/i);
        if (match) return "已开始语音会话 · " + match[1];

        match = normalized.match(/^Stopped\\s+voice\\s+chat\\s*[·•]\\s*(.+)$/i);
        if (match) {
            let dur = match[1]
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            return "已结束语音会话 · " + dur;
        }

        match = normalized.match(/^Voice\\s+chat\\s*[·•]\\s*(.+?)(?:\\s*[·•]\\s*(.+))?$/i);
        if (match) {
            const formatDur = (s) => s
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            if (match[2]) {
                return "语音会话 · " + match[1] + " · " + formatDur(match[2]);
            }
            if (/\\d+\\s*[hms]/i.test(match[1])) {
                return "语音会话 · " + formatDur(match[1]);
            }
            return "语音会话 · " + match[1];
        }

        match = normalized.match(/^[·•]\\s*(\\d{1,2}:\\d{2})\\s*[·•]\\s*(.+)$/);
        if (match) {
            const dur = match[2]
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            return " · " + match[1] + " · " + dur;
        }

        match = normalized.match(/^[·•]\\s*(.+)$/);
        if (match && /\\d+\\s*[hms]/i.test(match[1])) {
            const dur = match[1]
                .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
                .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分钟 ")
                .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
                .replace(/\\s+/g, " ")
                .trim();
            return " · " + dur;
        }

        if (/^Voice\\s+chat$/i.test(normalized)) return "语音会话";
        if (/^Voice\\s+transcript$/i.test(normalized)) return "语音逐字稿";
        if (/^Voice\\s+speed$/i.test(normalized)) return "语速";
        if (/^Listening\\.\\s*Ask\\s+anything\\.$/i.test(normalized)) return "正在聆听. 请随时提问.";

        if (/^Ask\\s+anything(?:,\\s*|\\s+)@\\s*to\\s+mention(?:,\\s*|\\s+)[\\\\/]\\s*for\\s+actions$/i.test(normalized)) {
            return "提问任何问题，使用 @ 提及，/ 执行操作";
        }
        if (/^Ask\\s+anything(?:,\\s*|\\s+)@\\s*to\\s+mention$/i.test(normalized)) {
            return "提问任何问题，使用 @ 提及";
        }
        if (/^Ask\\s+anything$/i.test(normalized)) {
            return "提问任何问题";
        }

        match = normalized.match(/^E\\.g\\.\\s*(locations[\\\\/]global[\\\\/]workforcePools(?:\\.\\.\\.|…)?)$/i);
        if (match) return "例如 " + match[1];

        match = normalized.match(/^Uses\\s+your\\s+local\\s+clone,\\s*(.+)$/i);
        if (match) return "使用您的本地克隆，" + match[1];
        if (/^Uses\\s+your\\s+local\\s+clone,?$/i.test(normalized)) return "使用您的本地克隆，";

        if (/^Your\\s+Antigravity\\s+use\\s+will\\s+be\\s+associated\\s+with\\s+provided\\s+project\\.?\\s*Make\\s+sure\\s+you\\s+trust\\s+the\\s+project\\s+ID\\s+before\\s+proceeding\\.?\\s*Account\\s+activity\\s+and\\s+data\\s+may\\s+be\\s+logged\\s+by\\s+your\\s+organization\\.?$/i.test(normalized)) {
            return "您对 Antigravity 的使用将与所提供的项目相关联. 在继续之前，请确保您信任该项目 ID. 您的组织可能会记录账号活动和数据.";
        }
        if (/^Make\\s+sure\\s+you\\s+trust\\s+the\\s+project\\s+ID\\s+before\\s+proceeding\\.?\\s*Account\\s+activity\\s+and\\s+data\\s+may\\s+be\\s+logged\\s+by\\s+your\\s+organization\\.?$/i.test(normalized)) {
            return "在继续之前，请确保您信任该项目 ID. 您的组织可能会记录账号活动和数据.";
        }

        if (/^Clones\\s+this\\s+repo\\s+in\\s+a\\s+cloud\\s+environment\\.?$/i.test(normalized)) {
            return "在云环境中克隆此仓库";
        }
        if (/^Loading\\s+branches(?:\\.\\.\\.|…)?$/i.test(normalized)) {
            return "正在加载分支...";
        }
        match = normalized.match(/^Repo\\s+default(?:\\s*[（(](.+?)[)）])?$/i);
        if (match) {
            return match[1] ? "仓库默认 (" + match[1] + ")" : "仓库默认";
        }

        if (/^Avoid\\s+uploading\\s+highly\\s+sensitive\\s+data/i.test(normalized)) {
            return "请避免上传高度敏感的数据，并核实智能体采取的操作. 请确保您拥有上传的任何内容或文件（包括未成年人内容）的";
        }
        if (/^to\\s+any\\s+content\\s+or\\s+files\\s+that\\s+you\\s+upload/i.test(normalized)) {
            return ". 请勿生成侵犯他人权利的内容，包括具有欺骗性、骚扰性或有害的内容. 使用 Antigravity 时，您必须遵守 Google 的 ";
        }
        if (/^[.。]?\\s*Your\\s+use\\s+is\\s+subject\\s+to\\s+the$/i.test(normalized)) {
            return ". 您对本服务的使用受 ";
        }

        match = normalized.match(/^Manage\\s+(project|workspace)\\s+(folders|resources) and settings\\.$/i);
        if (match) {
            const scope = match[1].toLowerCase() === "project" ? "项目" : "工作区";
            const target = match[2].toLowerCase() === "resources" ? "资源" : "文件夹";
            return "管理" + scope + target + "和设置.";
        }

        match = normalized.match(/^When toggled on,\\s+(.+?)\\s+collects usage data to help Google enhance performance and features\\.$/i);
        if (match) return "启用后，" + match[1] + " 会收集使用数据，以帮助 Google 改进性能和功能";

        match = normalized.match(/^Receive product updates, tips, and promotions from Google\\s+(.+?)\\s+via email\\.$/i);
        if (match) return "通过电子邮件接收 Google " + match[1] + " 的产品更新、使用技巧和推广信息.";

        match = normalized.match(/^When toggled on,\\s+(.+?)\\s+will use your AI credits to fulfill model requests once you're out of model quota\\.\\s+\\1\\s+will always use your model quota first before using AI credits\\.$/i);
        if (match) return "启用后，当模型配额用尽时，" + match[1] + " 将使用您的 AI 额度处理模型请求. 系统会优先使用模型配额，之后才使用 AI 额度.";

        if (normalized.includes('Limit') || normalized.includes('limit')) {
            match = normalized.match(/^(.+?)\\s+Weekly Limit(:?)$/i);
            if (match) {
                const prefix = match[1].trim();
                const isYour = /^your$/i.test(prefix);
                const colon = match[2] ? ":" : "";
                return (isYour ? "您的" : prefix + " ") + "每周配额限制" + colon;
            }

            match = normalized.match(/^(.+?)\\s+Weekly Limit Remaining(:?)$/i);
            if (match) {
                const prefix = match[1].trim();
                const isYour = /^your$/i.test(prefix);
                const colon = match[2] ? ":" : "";
                return (isYour ? "您的" : prefix + " ") + "每周配额剩余" + colon;
            }

            match = normalized.match(/^(.+?)\\s+(?:5-Hour|Five Hour|5h)\\s+Limit(:?)$/i);
            if (match) {
                const prefix = match[1].trim();
                const isYour = /^your$/i.test(prefix);
                const colon = match[2] ? ":" : "";
                return (isYour ? "您的" : prefix + " ") + "5 小时配额限制" + colon;
            }

            match = normalized.match(/^(.+?)\\s+(?:5-Hour|Five Hour|5h)\\s+Limit Remaining(:?)$/i);
            if (match) {
                const prefix = match[1].trim();
                const isYour = /^your$/i.test(prefix);
                const colon = match[2] ? ":" : "";
                return (isYour ? "您的" : prefix + " ") + "5 小时配额剩余" + colon;
            }
        }

        match = normalized.match(/^(\\d+(?:\\.\\d+)?%)\\s+left$/i);
        if (match) return match[1] + " 剩余";

        match = normalized.match(/^Build with\\s+(.+?)\\s+Plugins$/i);
        if (match) return "使用 " + match[1] + " 插件构建";

        match = normalized.match(/^Stream\\s+and\\s+control\\s+(.+?)\\s+directly\\s+in\\s+the\\s+side\\s+pane(\\.?)$/i);
        if (match && match[1].length <= 80 && !/[。，？！?!]|\\.\\s/.test(match[1]) && (!node || !isProseOrAgentMessage(node))) {
            return "直接在侧边面板中实时查看并控制 " + match[1] + (match[2] ? "." : "");
        }

        match = normalized.match(/^Plugins are packaged collections of skills and MCPs to help the Agent in\\s+(.+?)\\s+work with Google developer products\\. You can always change your choices in Settings\\.$/i);
        if (match) return "插件是打包的技能与 MCP 集合，用于帮助 " + match[1] + " 中的智能体使用 Google 开发者产品. 您随时可以在设置中更改选择.";

        match = normalized.match(/^Manage\\s+(project|workspace)\\s+folders, agent settings, and permissions\\.$/i);
        if (match) {
            const scope = match[1].toLowerCase() === "project" ? "项目" : "工作区";
            return "管理" + scope + "文件夹、智能体设置和权限.";
        }

        match = normalized.match(/^Agent settings and permissions for conversations outside of\\s+(projects|workspaces)\\.$/i);
        if (match) {
            const scope = match[1].toLowerCase() === "projects" ? "项目" : "工作区";
            return "用于不属于任何" + scope + "的会话的智能体设置和权限.";
        }

        match = normalized.match(/^File exceeds the (\\d+(?:\\.\\d+)?\\s*(?:[KMGTP]?B|bytes?))\\s+display limit(?:\\s*\\(([^)]+)\\))?\\.?$/i);
        if (match) {
            return "文件超过 " + match[1] + " 显示限制" + (match[2] ? " (" + match[2] + ")" : "");
        }

        match = normalized.match(/^Setting up WSL:\\s*(.+)$/i);
        if (match) return "正在设置 WSL: " + match[1];

        match = normalized.match(/^Deleted\\s+["“](.+?)["”][.。]?$/i);
        if (match) return "已删除“" + match[1] + "”";

        match = normalized.match(/^Enabled\\s+["“](.+?)["”][.。]?$/i);
        if (match) return "已启用“" + match[1] + "”";

        match = normalized.match(/^Disabled\\s+["“](.+?)["”][.。]?$/i);
        if (match) return "已禁用“" + match[1] + "”";

        match = normalized.match(/^Started\\s+["“](.+?)["”][.。]?$/i);
        if (match) return "已启动“" + match[1] + "”";

        match = normalized.match(/^Failed to start\\s+["“](.+?)["”][.。]?$/i);
        if (match) return "启动“" + match[1] + "”失败";

        match = normalized.match(/^Restarted\\s+["“](.+?)["”][.。]?$/i);
        if (match) return "已重启“" + match[1] + "”";

        match = normalized.match(/^Created\\s+(automation|scheduled task)\\s+["“](.+?)["”][.。]?$/i);
        if (match) {
            const entity = match[1].toLowerCase() === "automation" ? "自动化" : "计划任务";
            return "已创建" + entity + "“" + match[2] + "”";
        }

        match = normalized.match(/^Failed to (update|save|delete)\\s+["“](.+?)["”][.。]?$/i);
        if (match) {
            const act = match[1].toLowerCase();
            const verb = act === "update" ? "更新" : act === "save" ? "保存" : "删除";
            return verb + "“" + match[2] + "”失败";
        }

        match = normalized.match(/^(Automation|Task|Scheduled task)\\s+["“](.+?)["”]\\s+not found\\.?$/i);
        if (match) {
            const entity = match[1].toLowerCase() === "automation" ? "自动化" : "任务";
            return "未找到" + entity + "“" + match[2] + "”";
        }

        match = normalized.match(/^Agents created by this (automation|scheduled task) run in a dedicated (project|workspace) with its own permissions\\.\\s*You can change the permissions in the \\2 settings page\\.?$/i);
        if (match) {
            const entity = match[1].toLowerCase() === "automation" ? "自动化" : "计划任务";
            const scope = match[2].toLowerCase() === "project" ? "项目" : "工作区";
            return "由此" + entity + "创建的智能体会在具有独立权限的专用" + scope + "中运行. 您可以在" + scope + "设置页面中更改这些权限.";
        }

        match = normalized.match(/^Marked\\s+(\\d+)\\s+conversations?\\s+as\\s+(read|unread)[.。]?$/i);
        if (match) {
            const state = match[2].toLowerCase() === "read" ? "已读" : "未读";
            return "已将 " + match[1] + " 个会话标记为" + state;
        }

        match = normalized.match(/^All (scheduled tasks|automations) run (?:as|with the)\\s+(.+?)(?:\\s+model)?[.。]?$/i);
        if (match) {
            const entity = match[1].toLowerCase() === "automations" ? "自动化" : "计划任务";
            const model = match[2].replace(/[.。]+$/, '').trim();
            if (model) return "所有" + entity + "均以 " + model + " 模型运行";
        }

        match = normalized.match(/^(?:A|An)\\s+(automation|scheduled task)\\s+with ID\\s+(.+?)\\s+already exists\\.?$/i);
        if (match) {
            const entity = match[1].toLowerCase() === "automation" ? "自动化" : "计划任务";
            return "ID 为 " + match[2] + " 的" + entity + "已存在";
        }

        match = normalized.match(/^Domains:\\s+(.+)$/i);
        if (match) return "域名：" + match[1];

        match = normalized.match(/^Scopes:\\s+(.+)$/i);
        if (match) return "权限范围：" + match[1];

        match = normalized.match(/^Secret for a new\\s+(.+?)\\s+account$/i);
        if (match) return "用于新 " + match[1] + " 账号的密钥";

        match = normalized.match(/^Secret for\\s+(.+)$/i);
        if (match) return "用于 " + match[1] + " 的密钥";

        match = normalized.match(/^Managed by the\\s+(.+?)\\s+automation$/i);
        if (match) return "由 " + match[1] + " 自动化管理";

        // Permission options (both pure English and half-translated recovery)
        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, and always allow|是，且始终允许)(?: '(.+)')?\\s+in this project$/i);
        if (match) return match[1] ? "是，且在此项目中始终允许运行 '" + match[1] + "'" : "是，且在此项目中始终允许";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, and always allow|是，且始终允许)(?: '(.+)')?\\s+when not in a project$/i);
        if (match) return match[1] ? "是，且在不属于任何项目时始终允许运行 '" + match[1] + "'" : "是，且在不属于任何项目时始终允许";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, and always allow|是，且始终允许)(?: '(.+)')?\\s+in this workspace$/i);
        if (match) return match[1] ? "是，且在此工作区中始终允许运行 '" + match[1] + "'" : "是，且在此工作区中始终允许";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, and always allow|是，且始终允许)(?: '(.+)')?\\s+in this conversation$/i);
        if (match) return match[1] ? "是，且在此会话中始终允许运行 '" + match[1] + "'" : "是，且在此会话中始终允许";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, and always allow|是，且始终允许)\\s*'(.+)'$/i);
        if (match) return "是，且始终允许运行 '" + match[1] + "'";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, save rule|是，保存规则)(?:\\s*(?:for|用于)\\s*'(.+)')?\\s+in this project$/i);
        if (match) return match[1] ? "是，在此项目中为 '" + match[1] + "' 保存规则" : "是，在此项目中保存规则";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, save rule|是，保存规则)(?:\\s*(?:for|用于)\\s*'(.+)')?\\s+when not in a project$/i);
        if (match) return match[1] ? "是，在不属于任何项目时为 '" + match[1] + "' 保存规则" : "是，在不属于任何项目时保存规则";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, save rule|是，保存规则)(?:\\s*(?:for|用于)\\s*'(.+)')?\\s+in this workspace$/i);
        if (match) return match[1] ? "是，在此工作区中为 '" + match[1] + "' 保存规则" : "是，在此工作区中保存规则";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, save rule|是，保存规则)(?:\\s*(?:for|用于)\\s*'(.+)')?\\s+in this conversation$/i);
        if (match) return match[1] ? "是，在此会话中为 '" + match[1] + "' 保存规则" : "是，在此会话中保存规则";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, save rule|是，保存规则)(?:\\s*(?:for|用于)\\s*'(.+)')?\\s+globally$/i);
        if (match) return match[1] ? "是，全局为 '" + match[1] + "' 保存规则" : "是，全局保存规则";

        match = normalized.match(/^(?:(?:\\[\\d+\\]|\\d+[.):]?)\\s+)?(?:Yes, save rule|是，保存规则)\\s*(?:for|用于)\\s*'(.+)'$/i);
        if (match) return "是，为 '" + match[1] + "' 保存规则";

        // Permission questions
        match = normalized.match(/^(?:Save rule to always allow|保存为始终允许规则)\\s+(.+?)\\??$/i);
        if (match) {
            let act = match[1].toLowerCase();
            let actTrans = null;
            if (act === 'read access to this path') actTrans = '读取此路径';
            else if (act === 'write access to this path') actTrans = '写入此路径';
            else if (act === 'reading this url') actTrans = '读取此 URL';
            else if (act === 'executing actions on this url') actTrans = '在此 URL 上执行操作';
            else if (act === 'running this command') actTrans = '运行此命令';
            else if (act === 'running this command outside the sandbox') actTrans = '在沙箱外运行此命令';
            else if (act === 'using this mcp tool') actTrans = '使用此 MCP 工具';
            else if (act === 'a one-time administrator (uac) elevation') actTrans = '单次管理员 (UAC) 提权';
            else if (act === 'access to this resource') actTrans = '访问此资源';
            if (actTrans) {
                const separator = /[A-Za-z0-9]$/.test(actTrans) ? " 的规则？" : "的规则？";
                return "保存为始终允许" + actTrans + separator;
            }
        }

        match = normalized.match(/^Allow\\s+(.+?)\\??$/i);
        if (match) {
            let act = match[1].toLowerCase();
            let actTrans = null;
            if (act === 'read access to this path') actTrans = '读取此路径';
            else if (act === 'write access to this path') actTrans = '写入此路径';
            else if (act === 'reading this url') actTrans = '读取此 URL';
            else if (act === 'executing actions on this url') actTrans = '在此 URL 上执行操作';
            else if (act === 'running this command') actTrans = '运行此命令';
            else if (act === 'running this command outside the sandbox') actTrans = '在沙箱外运行此命令';
            else if (act === 'using this mcp tool') actTrans = '使用此 MCP 工具';
            else if (act === 'a one-time administrator (uac) elevation') actTrans = '单次管理员 (UAC) 提权';
            else if (act === 'access to this resource') actTrans = '访问此资源';
            if (actTrans) return "是否允许" + actTrans + "？";
        }

        // Antigravity 2.38.0 Settings & Dialog dynamic templates (including multi-text-node <p> outside prose/agent-message)
        if (!node || !isProseOrAgentMessage(node)) {
            match = normalized.match(/^No\\s+settings\\s+match\\s+"(.+)"\\.?$/i);
            if (match) return "没有匹配“" + match[1] + "”的设置";

            match = normalized.match(/^No\\s+sites\\s+match\\s+"(.+)"\\.?$/i);
            if (match) return "没有匹配“" + match[1] + "”的网站。";

            match = normalized.match(/^No\\s+matching\\s+languages\\s+for\\s+"(.+)"\\.?$/i);
            if (match) return "没有匹配“" + match[1] + "”的语言";

            match = normalized.match(/^No\\s+messages\\s+matching\\s+"(.+)"\\.?$/i);
            if (match) return "没有匹配“" + match[1] + "”的消息";

            match = normalized.match(/^Telemetry\\s+is\\s+turned\\s+off\\s+for\\s+your\\s+account\\.\\s+This\\s+means\\s+(.{1,60})\\s+does\\s+not\\s+collect\\s+any\\s+of\\s+your\\s+prompts,\\s*content,\\s*or\\s+model\\s+responses,\\s*but\\s+will\\s+still\\s+collect\\s+general\\s+usage\\s+patterns\\s*\\(e\\.g\\.,\\s*feature\\s+adoption,\\s*active\\s+user\\s+counts\\)\\.?$/i);
            if (match) return "您的账号已关闭遥测。这意味着 " + match[1] + " 不会收集您的提示词、内容或模型回复，但仍会收集常规使用情况（例如功能采用率、活跃用户数）。";

            match = normalized.match(/^This\\s+permanently\\s+deletes\\s+all\\s+of\\s+your\\s+(.{1,60})\\s+conversations,\\s*projects,\\s*scheduled\\s+tasks,\\s*connected\\s+plugins\\s+and\\s+settings,\\s*and\\s+stops\\s+any\\s+running\\s+(.{1,60})\\.\\s*It\\s+can't\\s+be\\s+undone\\.\\s*Data\\s+in\\s+the\\s+desktop\\s+app\\s+and\\s+your\\s+Google\\s+account\\s+are\\s+not\\s+affected,\\s*and\\s+you\\s+can\\s+keep\\s+using\\s+(.{1,60})\\s+afterwards\\.?$/i);
            if (match) return "这将永久删除您的所有 " + match[1] + " 会话、项目、定时任务、已连接插件和设置，并停止正在运行的 " + match[2] + "。此操作无法撤销。桌面应用和您的 Google 账号中的数据不受影响，此后您仍可继续使用 " + match[3] + "。";

            match = normalized.match(/^Permanently\\s+delete\\s+your\\s+(.{1,60})\\s+conversations,\\s*projects,\\s*scheduled\\s+tasks,\\s*connected\\s+plugins\\s+and\\s+settings\\.\\s*Data\\s+in\\s+the\\s+desktop\\s+app\\s+and\\s+your\\s+Google\\s+account\\s+are\\s+not\\s+affected\\.?$/i);
            if (match) return "永久删除您的 " + match[1] + " 会话、项目、定时任务、已连接插件和设置。桌面应用和您的 Google 账号中的数据不受影响。";

            match = normalized.match(/^Delete\\s+all\\s+(.{1,60})\\s+data(\\?)?$/i);
            if (match) return "删除所有 " + match[1] + " 数据" + (match[2] ? "？" : "");

            match = normalized.match(/^Manage\\s+(.{1,60})\\s+app\\s+settings\\.?$/i);
            if (match) return "管理 " + match[1] + " 应用设置。";

            match = normalized.match(/^Give\\s+each\\s+Best\\s+of\\s+N\\s+fork\\s+a\\s+full\\s+clone\\s+of\\s+your\\s+workspace,\\s*including\\s+its\\s+local\\s+commit\\s+history\\.\\s*Choosing\\s+a\\s+winner\\s+then\\s+gives\\s+your\\s+workspace\\s+that\\s+fork's\\s+state,\\s*so\\s+the\\s+commits\\s+it\\s+made\\s+are\\s+kept\\.\\s*Forks\\s+take\\s+longer\\s+to\\s+create\\s+than\\s+the\\s+default\\s+CitC\\s+clone\\.(?:\\s+See\\s+(.+?)\\.?)?$/i);
            if (match) return "为每个 Best of N 分支提供工作区的完整克隆（包含本地提交历史）。选定胜出方案后，工作区将采用该分支的状态并保留其提交。创建分支耗时比默认 CitC 克隆更长。" + (match[1] ? "详见 " + match[1] + "。" : "");

            match = normalized.match(/^Give\\s+each\\s+Best\\s+of\\s+N\\s+fork\\s+its\\s+own\\s+clone\\s+of\\s+your\\s+Git\\s+repository\\s+instead\\s+of\\s+a\\s+copy-on-write\\s+overlay\\.\\s*Each\\s+fork\\s+is\\s+then\\s+a\\s+real\\s+repository,\\s*so\\s+commits\\s+it\\s+makes\\s+are\\s+kept\\s+when\\s+you\\s+choose\\s+it\\s+as\\s+the\\s+winner\\.\\s*Forks\\s+take\\s+longer\\s+to\\s+create,\\s*and\\s+the\\s+wait\\s+grows\\s+with\\s+the\\s+size\\s+of\\s+your\\s+repository\\.(?:\\s+See\\s+(.+?)\\.?)?$/i);
            if (match) return "为每个 Best of N 分支创建独立的 Git 仓库克隆而非写时复制叠层，使其成为真实仓库并在选为胜出方案时保留提交。创建分支会更耗时，且等待时间随仓库体积增加。" + (match[1] ? "详见 " + match[1] + "。" : "");

            match = normalized.match(/^Used\\s+for:\\s*(.{1,160})$/i);
            if (match) return "用途：" + match[1];

            match = normalized.match(/^Sign-in\\s+failed:\\s*(.{1,200})$/i);
            if (match) return "登录失败：" + match[1];

            match = normalized.match(/^Opened\\s+from\\s+(.{1,100})$/i);
            if (match) return "打开自 " + match[1];

            match = normalized.match(/^Configure\\s+global\\s+network\\s+secrets\\s+and\\s+environment\\s+variables\\s+for\\s+your\\s+(.{1,60})\\s+environments\\.?$/i);
            if (match) return "为您的 " + match[1] + " 环境配置全局网络密钥和环境变量。";

            match = normalized.match(/^Configure\\s+global\\s+network\\s+secrets\\s+for\\s+your\\s+(.{1,60})\\s+environments\\.?$/i);
            if (match) return "为您的 " + match[1] + " 环境配置全局网络密钥。";

            match = normalized.match(/^Environment\\s+variable\\s+"(.{1,80})"\\s+is\\s+reserved\\s+by\\s+the\\s+system\\s+and\\s+cannot\\s+be\\s+used\\.\\s+Choose\\s+a\\s+different\\s+(key|name)\\.?$/i);
            if (match) return "环境变量“" + match[1] + "”为系统保留名称，无法使用，请换用其他" + (/^key$/i.test(match[2]) ? "键名" : "名称") + "。";

            match = normalized.match(/^Are\\s+you\\s+sure\\s+you\\s+want\\s+to\\s+delete\\s+the\\s+hook\\s+"(.{1,120})"\\?$/i);
            if (match) return "确定要删除钩子“" + match[1] + "”吗？";

            match = normalized.match(/^All\\s+(.{1,120})\\s+will\\s+be\\s+revoked\\.\\s+The\\s+plugin\\s+will\\s+ask\\s+before\\s+doing\\s+this\\s+again\\.?$/i);
            if (match) return "将撤销全部 " + match[1] + "。插件下次执行此操作前会再次询问。";

            match = normalized.match(/^This\\s+deletes\\s+(.{1,80})\\s*\\(([^)]{1,40})\\)\\s+from\\s+your\\s+machine\\.\\s+You\\s+can't\\s+undo\\s+this\\.?$/i);
            if (match) return "这将从本机删除 " + match[1] + " (" + match[2] + ")，此操作无法撤销。";

            match = normalized.match(/^A\\s+project's\\s+private\\s+resources\\s+must\\s+all\\s+belong\\s+to\\s+one\\s+owner\\s*\\(([^)]{1,80})\\)\\.?$/i);
            if (match) return "项目的私有资源必须全部归属同一所有者 (" + match[1] + ")。";

            match = normalized.match(/^Exceeded\\s+the\\s+customization\\s+token\\s+budget\\s*\\(([^)]{1,40})\\s+tokens\\)\\s+and\\s+was\\s+excluded\\s+from\\s+context\\.?$/i);
            if (match) return "超出个性化定制 Token 预算（" + match[1] + " tokens），已从上下文中排除。";

            match = normalized.match(/^Exceeded\\s+the\\s+rules\\s+token\\s+budget\\.\\s+Full\\s+rule\\s+content\\s*\\(([^)]{1,40})\\s+tokens\\)\\s+was\\s+replaced\\s+with\\s+a\\s+lightweight\\s+file-path\\s+pointer\\s+in\\s+context\\.?$/i);
            if (match) return "超出规则 Token 预算。完整规则内容（" + match[1] + " tokens）已在上下文中替换为轻量级文件路径指针。";

            match = normalized.match(/^All\\s+tools\\s+in\\s+this\\s+MCP\\s+server\\s*\\(([^)]{1,40})\\s+tokens\\)\\s+exceeded\\s+the\\s+customization\\s+budget\\s+and\\s+were\\s+excluded\\s+from\\s+context\\.?$/i);
            if (match) return "此 MCP 服务器中的所有工具（" + match[1] + " tokens）均超出个性化定制预算，已从上下文中排除。";

            match = normalized.match(/^No\\s+cookies\\s+found\\s+for\\s+(.{1,120})\\s+in\\s+Chrome\\.?$/i);
            if (match) return "在 Chrome 中未找到 " + match[1] + " 的 Cookie。";

            match = normalized.match(/^Couldn't\\s+import\\s+cookies\\s+for\\s+(.{1,120})\\.\\s+Try\\s+again\\.?$/i);
            if (match) return "无法导入 " + match[1] + " 的 Cookie，请重试。";

            match = normalized.match(/^Imported\\s+(.{1,80})\\s+for\\s+(.{1,120})\\s+from\\s+(.{1,80})\\.?$/i);
            if (match) return "已从 " + match[3] + " 为 " + match[2] + " 导入 " + match[1] + "。";

            match = normalized.match(/^Deleted\\s+cookies\\s+for\\s+(.{1,120})$/i);
            if (match) return "已删除 " + match[1] + " 的 Cookie";

            match = normalized.match(/^Delete\\s+cookies\\s+for\\s+(.{1,120})$/i);
            if (match) return "删除 " + match[1] + " 的 Cookie";

            match = normalized.match(/^Couldn't\\s+delete\\s+cookies\\s+for\\s+(.{1,120})\\.\\s*Try\\s+again\\.?$/i);
            if (match) return "无法删除 " + match[1] + " 的 Cookie，请重试。";

            match = normalized.match(/^A\\s+(project|workspace)\\s+with\\s+this\\s+name\\s+already\\s+exists\\.?$/i);
            if (match) return "已存在同名的" + (/^workspace$/i.test(match[1]) ? "工作区" : "项目") + "。";

            match = normalized.match(/^Honors\\s+standard\\s+VS\\s+Code\\s+shortcuts\\s+without\\s+collisions\\s*\\(e\\.g\\.\\s*(.+?)\\)\\.?$/i);
            if (match) return "遵循标准 VS Code 快捷键且避免冲突（例如 " + match[1] + "）。";

            match = normalized.match(/^Uses\\s+standalone\\s+Antigravity\\s+chords\\s*\\(e\\.g\\.\\s*(.+)$/i);
            if (match) return "使用独立 Antigravity 快捷键组合（例如 " + match[1];
        }

        if (!node || !isContentBodyContainer(node)) {
            match = normalized.match(/^Version\\s+(v?\\d+\\.\\d+(?:\\.\\d+)?(?:[-+][A-Za-z0-9._-]+)?)$/i);
            if (match) return "版本 " + match[1];

            match = normalized.match(/^((?:Ctrl|Cmd|Alt|Shift|⌘|⌥|⇧|⌃)\\+Enter|Enter)\\s+Sends\\s+immediately$/i);
            if (match) return match[1] + " 立即发送";

            match = normalized.match(/^((?:Ctrl|Cmd|Alt|Shift|⌘|⌥|⇧|⌃)\\+Enter|Enter)\\s+Queues\\s+after\\s+the\\s+turn$/i);
            if (match) return match[1] + " 在当前轮次后排队发送";

            match = normalized.match(/^((?:Ctrl|Cmd|Alt|Shift|⌘|⌥|⇧|⌃)\\+Enter|Enter)\\s+On\\s+empty\\s+prompt,\\s*sends\\s+next\\s+in\\s+queue$/i);
            if (match) return match[1] + " 输入框为空时发送队列中的下一条";

            match = normalized.match(/^Available\\s+AI\\s+credits:\\s*(.{1,60})$/i);
            if (match) return "可用 AI 额度：" + match[1];

            match = normalized.match(/^Saved\\s+Gemini\\s+API\\s+key\\s+ending\\s+in\\s+(.{1,24})$/i);
            if (match) return "已保存尾号为 " + match[1] + " 的 Gemini API 密钥";

            match = normalized.match(/^[·•]\\s*Expires\\s+(.{1,40})\\s*\\((\\d+)d\\s+left\\)$/i);
            if (match) return "· " + match[1] + " 到期（剩余 " + match[2] + " 天）";

            match = normalized.match(/^Redeemed\\s+(.{1,60})!\\s+(.{1,80})\\s+(?:is|are)\\s+back\\s+to\\s+100%\\.?$/i);
            if (match) return "已兑换 " + match[1] + "！" + match[2] + " 已恢复至 100%。";

            match = normalized.match(/^Last\\s+used\\s+(.{1,60})$/i);
            if (match) return "上次使用：" + match[1];

            match = normalized.match(/^Permission\\s+for\\s+(.{1,80})$/i);
            if (match) return match[1] + " 的权限";

            match = normalized.match(/^Organization:\\s*(.{1,100})$/i);
            if (match) return "组织：" + match[1];

            match = normalized.match(/^Project\\s+ID:\\s*(.{1,100})$/i);
            if (match) return "项目 ID：" + match[1];

            match = normalized.match(/^Location:\\s*(.{1,80})$/i);
            if (match) return "地区：" + match[1];

            match = normalized.match(/^Managed\\s+by\\s+(.{1,80})$/i);
            if (match) return "由 " + match[1] + " 管理";

            match = normalized.match(/^(.{1,80})\\s+\\(disabled\\s+by\\s+admin\\)$/i);
            if (match) return match[1] + "（管理员已禁用）";

            match = normalized.match(/^Exited\\s+with\\s+code\\s+(-?\\d+)\\.?$/i);
            if (match) return "退出码：" + match[1] + "。";

            match = normalized.match(/^Replace\\s+environment\\s+variable:\\s*(.{1,100})$/i);
            if (match) return "替换环境变量：" + match[1];

            match = normalized.match(/^Replace\\s+secret:\\s*(.{1,100})$/i);
            if (match) return "替换密钥：" + match[1];

            match = normalized.match(/^Please\\s+fill\\s+in\\s+all\\s+required\\s+fields:\\s*(.{1,160})$/i);
            if (match) return "请填写所有必填字段：" + match[1];

            match = normalized.match(/^Conflicts\\s+with\\s+"(.{1,100})"\\s*\\(press\\s+Enter\\s+to\\s+replace\\)$/i);
            if (match) return "与“" + match[1] + "”冲突（按 Enter 替换）";

            match = normalized.match(/^Conflicts\\s+with\\s+"(.{1,100})"$/i);
            if (match) return "与“" + match[1] + "”冲突";

            match = normalized.match(/^Conflict:\\s*also\\s+assigned\\s+to\\s+(.{1,100})$/i);
            if (match) return "冲突：同时分配给了 " + match[1];

            match = normalized.match(/^Recording\\s+shortcut\\s+for\\s+(.{1,100})\\.\\s+Press\\s+keys\\s+to\\s+bind,\\s*Enter\\s+to\\s+save,\\s*Escape\\s+to\\s+cancel\\.?$/i);
            if (match) return "正在录制“" + match[1] + "”的快捷键。按下按键以绑定，Enter 保存，Esc 取消。";

            match = normalized.match(/^Remove\\s+shortcut\\s+(.{1,40})\\s+for\\s+(.{1,100})$/i);
            if (match) return "移除 " + match[2] + " 的快捷键 " + match[1];

            match = normalized.match(/^Shortcut\\s+(.{1,40})\\s+for\\s+(.{1,100})$/i);
            if (match) return match[2] + " 的快捷键 " + match[1];

            match = normalized.match(/^Add\\s+shortcut\\s+for\\s+(.{1,100})$/i);
            if (match) return "为 " + match[1] + " 添加快捷键";

            match = normalized.match(/^Reset\\s+(.{1,100})\\s+to\\s+default$/i);
            if (match) return "将 " + match[1] + " 重置为默认";

            match = normalized.match(/^Low\\s+contrast\\s+ratio\\s*\\(([\\d.]+:1)\\)\\.\\s+Text\\s+may\\s+be\\s+hard\\s+to\\s+read\\.?$/i);
            if (match) return "对比度偏低（" + match[1] + "），文字可能较难阅读。";

            match = normalized.match(/^Choose\\s+(.{1,40})'s\\s+Voice$/i);
            if (match) return "选择 " + match[1] + " 的声音";

            match = normalized.match(/^(.{1,40}),\\s*voice\\s+(\\d+)\\s+of\\s+(\\d+)$/i);
            if (match) return match[1] + "，第 " + match[2] + " / " + match[3] + " 个声音";

            match = normalized.match(/^Revoke\\s+all:\\s*(.{1,100})$/i);
            if (match) return "全部撤销：" + match[1];

            match = normalized.match(/^Revoke:\\s*(.{1,100})$/i);
            if (match) return "撤销：" + match[1];

            match = normalized.match(/^Add\\s+label\\s+for\\s+(.{1,80})$/i);
            if (match) return "为 " + match[1] + " 添加标签";

            match = normalized.match(/^Label\\s+for\\s+(.{1,80})$/i);
            if (match) return match[1] + " 的标签";

            match = normalized.match(/^New\\s+secret\\s+for\\s+(.{1,80})$/i);
            if (match) return match[1] + " 的新密钥";

            match = normalized.match(/^Authorization\\s+code\\s+for\\s+(.{1,80})$/i);
            if (match) return match[1] + " 的授权码";

            match = normalized.match(/^Auth\\s+code\\s+for\\s+(.{1,80})$/i);
            if (match) return match[1] + " 的授权码";

            match = normalized.match(/^Make\\s+(.{1,80})\\s+the\\s+default\\s+(.{1,60})\\s+account$/i);
            if (match) return "将 " + match[1] + " 设为默认 " + match[2] + " 账号";

            match = normalized.match(/^Trusted\\s+through\\s+(.{1,120})$/i);
            if (match) return "已通过 " + match[1] + " 信任";

            match = normalized.match(/^Edit\\s+(project|workspace)\\s+name$/i);
            if (match) return "编辑" + (/^workspace$/i.test(match[1]) ? "工作区" : "项目") + "名称";

            match = normalized.match(/^Select\\s+all\\s+in\\s+(.{1,100})$/i);
            if (match) return "全选 " + match[1] + " 中的项";

            match = normalized.match(/^Start\\s+Best-of-(\\d+)$/i);
            if (match) return "启动 " + match[1] + " 方案对比 (Best-of-" + match[1] + ")";

            if (node && /^(?:Import|Replace|Never|Hidden|Trust|Inspect|Respond|Pause|Resume)$/.test(normalized)) {
                const hostEl = node.nodeType === 1 ? node : node.parentElement;
                if (hostEl && isIsolatedUiControlLabel(node, normalized, normalized)) {
                    const ctrlTag = hostEl.tagName ? hostEl.tagName.toUpperCase() : '';
                    const ctrlRole = hostEl.getAttribute ? hostEl.getAttribute('role') : null;
                    const inUiCtrl =
                        ctrlTag === 'BUTTON' ||
                        ctrlTag === 'OPTION' ||
                        ctrlRole === 'button' ||
                        ctrlRole === 'option' ||
                        ctrlRole === 'menuitem' ||
                        Boolean(hostEl.closest && hostEl.closest('button, [role="button"], [role="option"], [role="menuitem"], [role="dialog"], [role="alertdialog"], [data-testid="settings-sidebar"], .agy-card'));
                    if (inUiCtrl) {
                        const uiActionMap = {
                            Import: "导入",
                            Replace: "替换",
                            Never: "从不",
                            Hidden: "已隐藏",
                            Trust: "信任",
                            Inspect: "查看详情",
                            Respond: "回复",
                            Pause: "暂停",
                            Resume: "继续"
                        };
                        return uiActionMap[normalized];
                    }
                }
            }

            match = normalized.match(/^Chrome:\\s*(.{1,80})$/i);
            if (match) return "Chrome：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+save\\s+project\\s+permissions:\\s*(.+)$/i);
            if (match) return "保存项目权限失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+save\\s+cloud\\s+permission\\s+settings:\\s*(.+)$/i);
            if (match) return "保存云端权限设置失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+write\\s+MCP\\s+config:\\s*(.+)$/i);
            if (match) return "写入 MCP 配置失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+resolve\\s+folder:\\s*(.+)$/i);
            if (match) return "解析文件夹失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+update\\s+agent:\\s*(.+)$/i);
            if (match) return "更新智能体失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+toggle\\s+plugin:\\s*(.+)$/i);
            if (match) return "切换插件状态失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+delete\\s+recordings:\\s*(.+)$/i);
            if (match) return "删除录音失败：" + match[1];

            match = normalized.match(/^Error\\s+(signing\\s+in\\s+to\\s+MCP\\s+server|starting\\s+sign-in|submitting\\s+auth\\s+code|disconnecting\\s+MCP\\s+server|installing\\s+MCP\\s+server|toggling\\s+MCP\\s+server|deleting\\s+MCP\\s+server|restarting\\s+MCP\\s+server|toggling\\s+tool|refreshing\\s+MCP\\s+servers):\\s*(.+)$/i);
            if (match) {
                const errActionMap = {
                    'signing in to mcp server': '登录 MCP 服务器',
                    'starting sign-in': '发起登录',
                    'submitting auth code': '提交授权码',
                    'disconnecting mcp server': '断开 MCP 服务器',
                    'installing mcp server': '安装 MCP 服务器',
                    'toggling mcp server': '切换 MCP 服务器',
                    'deleting mcp server': '删除 MCP 服务器',
                    'restarting mcp server': '重启 MCP 服务器',
                    'toggling tool': '切换工具',
                    'refreshing mcp servers': '刷新 MCP 服务器'
                };
                const lbl = errActionMap[match[1].toLowerCase()] || match[1];
                return lbl + "出错：" + match[2];
            }

            match = normalized.match(/^Load\\s+older\\s+messages,\\s*showing\\s+(\\d+)\\s+of\\s+(\\d+)$/i);
            if (match) return "加载较早消息，当前显示 " + match[1] + " / " + match[2];

            match = normalized.match(/^No\\s+messages\\s+in\\s+last\\s+(\\d+)\\s+steps\\s*[—·-]\\s*load\\s+(older|more)$/i);
            if (match) return "最近 " + match[1] + " 步暂无消息 · " + (/^older$/i.test(match[2]) ? "加载较早消息" : "加载更多");

            match = normalized.match(/^No\\s+messages\\s+in\\s+last\\s+(\\d+)\\s+steps,\\s*load\\s+older$/i);
            if (match) return "最近 " + match[1] + " 步暂无消息，加载较早消息";

            match = normalized.match(/^Waiting\\s+for\\s+(\\d+)\\s+timers?$/i);
            if (match) return "正在等待 " + match[1] + " 个计时器";

            match = normalized.match(/^Waiting\\s+for\\s+(\\d+)\\s+(subagents?|background\\s+tasks?)$/i);
            if (match) return "正在等待 " + match[1] + " 个" + (/subagent/i.test(match[2]) ? "子智能体" : "后台任务");

            match = normalized.match(/^Waiting\\s+for\\s+approval\\s+to\\s+([a-z][a-z ]{1,30}?)(?::\\s*(.+))?$/i);
            if (match) {
                const verbMap = {
                    read: "读取",
                    write: "写入",
                    edit: "编辑",
                    run: "运行",
                    execute: "执行",
                    access: "访问",
                    delete: "删除",
                    open: "打开",
                    connect: "连接",
                    use: "使用",
                    install: "安装",
                    modify: "修改"
                };
                const verbKey = match[1].trim().toLowerCase();
                const verbZh = verbMap[verbKey];
                if (verbZh) {
                    return "等待批准" + verbZh + (match[2] ? "：" + match[2] : "");
                }
            }

            match = normalized.match(/^Waiting\\s+for\\s+your\\s+input\\s*\\(([^()]{1,60})\\)$/i);
            if (match) return "正在等待您的输入 (" + match[1] + ")";

            match = normalized.match(/^Plan,\\s*(\\d+)\\s+of\\s+(\\d+)\\s+steps?\\s+done$/i);
            if (match) return "计划：已完成 " + match[1] + " / " + match[2] + " 步";

            match = normalized.match(/^(\\d+\\/\\d+)\\s+(?:steps|个步骤)(?:\\s*[·•]\\s*(\\d+)\\s+(?:failed|个失败))?(?:\\s*[·•]\\s*(\\d+)\\s+(?:skipped|个已跳过))?\\.\\s*(Show|Hide)\\s+plan$/i);
            if (match) {
                let res = match[1] + " 个步骤";
                if (match[2]) res += " · " + match[2] + " 个失败";
                if (match[3]) res += " · " + match[3] + " 个已跳过";
                return res + "。" + (/^hide$/i.test(match[4]) ? "收起计划" : "展开计划");
            }

            match = normalized.match(/^Turn\\s+(\\d+)\\s+of\\s+(\\d+)$/i);
            if (match) return "第 " + match[1] + " / " + match[2] + " 轮";

            match = normalized.match(/^More\\s+options\\s+for\\s+(.+)$/i);
            if (match && match[1].length <= 100) return match[1] + " 的更多选项";

            match = normalized.match(/^Agent\\s+permissions\\s+preset\\s+selector,\\s*current:\\s*(.+)$/i);
            if (match && match[1].length <= 60) {
                const presetMap = {
                    'default': "默认",
                    'request review': "请求审查",
                    'auto': "自动",
                    'turbo': "极速",
                    'full machine': "全机访问",
                    'custom': "自定义",
                    'inherit global': "继承全局"
                };
                const rawPreset = norm(match[1]);
                const pZh = presetMap[rawPreset.toLowerCase()] || map.get(rawPreset) || lowerMap.get(rawPreset.toLowerCase()) || rawPreset;
                return "智能体权限预设选择器，当前：" + pZh;
            }

            match = normalized.match(/^Agent\\s+permissions\\s+preset:\\s*([^,]{1,40}),\\s*(.+)$/i);
            if (match) {
                const presetMap = {
                    'default': "默认",
                    'request review': "请求审查",
                    'auto': "自动",
                    'turbo': "极速",
                    'full machine': "全机访问",
                    'custom': "自定义",
                    'inherit global': "继承全局"
                };
                const rawPreset = norm(match[1]);
                const pZh = presetMap[rawPreset.toLowerCase()] || map.get(rawPreset) || lowerMap.get(rawPreset.toLowerCase()) || rawPreset;
                const rawDesc = norm(match[2]);
                const dZh = map.get(rawDesc) || lowerMap.get(rawDesc.toLowerCase()) || rawDesc;
                return "智能体权限预设：" + pZh + "，" + dZh;
            }

            match = normalized.match(/^Showing\\s+first\\s+(\\d+)\\s+references$/i);
            if (match) return "当前显示前 " + match[1] + " 条引用";

            match = normalized.match(/^Showing\\s+latest\\s+(\\d+)\\s+browser\\s+steps$/i);
            if (match) return "当前显示最近 " + match[1] + " 步浏览器操作";

            match = normalized.match(/^Open\\s+Subagent:\\s*(.+)$/i);
            if (match && match[1].length <= 120) return "打开子智能体：" + match[1];

            match = normalized.match(/^This\\s+(project|workspace)\\s+overrides\\s+your\\s+global\\s+permission\\s+settings\\.?$/i);
            if (match) return "此" + (/^workspace$/i.test(match[1]) ? "工作区" : "项目") + "已覆盖您的全局权限设置。";

            match = normalized.match(/^(\\d+)\\s+needing\\s+your\\s+input$/i);
            if (match) return match[1] + " 项等待您的输入";

            match = normalized.match(/^(\\d+)\\s+comments?$/i);
            if (match) return match[1] + " 条评论";

            match = normalized.match(/^Show\\s+(\\d+)\\s+earlier\\s+steps?$/i);
            if (match) return "显示前 " + match[1] + " 步";

            match = normalized.match(/^(Workspace|Project)\\s+(archived|deleted)$/i);
            if (match) {
                const scopeZh = /^workspace$/i.test(match[1]) ? "工作区" : "项目";
                const actZh = /^archived$/i.test(match[2]) ? "已归档" : "已删除";
                return scopeZh + actZh;
            }

            match = normalized.match(/^Failed\\s+to\\s+(archive|delete)\\s+(workspace|project)$/i);
            if (match) {
                const actZh = /^archive$/i.test(match[1]) ? "归档" : "删除";
                const scopeZh = /^workspace$/i.test(match[2]) ? "工作区" : "项目";
                return actZh + scopeZh + "失败";
            }

            match = normalized.match(/^Connected\\s+to\\s+(.+)$/i);
            if (match && match[1].length <= 100) return "已连接到 " + match[1];

            match = normalized.match(/^Couldn't\\s+connect\\s+to\\s+(.+)$/i);
            if (match && match[1].length <= 100) return "无法连接到 " + match[1];

            match = normalized.match(/^Failed\\s+to\\s+save\\s+(project\\s+settings|settings|project):\\s*(.+)$/i);
            if (match) {
                const kind = match[1].toLowerCase();
                const label = kind === "project settings" ? "项目设置" : kind === "project" ? "项目" : "设置";
                return "保存" + label + "失败：" + match[2];
            }

            match = normalized.match(/^Failed\\s+to\\s+create\\s+project:\\s*(.+)$/i);
            if (match) return "创建项目失败：" + match[1];

            match = normalized.match(/^Failed\\s+to\\s+unarchive\\s+project:\\s*(.+)$/i);
            if (match) return "取消归档项目失败：" + match[1];

            match = normalized.match(/^Permission:\\s*(.+)$/i);
            if (match && match[1].length <= 60) {
                const pMap = { 'default': "默认", 'request review': "请求审查", 'auto': "自动", 'turbo': "极速", 'full machine': "全机访问", 'custom': "自定义", 'inherit global': "继承全局" };
                const rawP = norm(match[1]);
                return "权限：" + (pMap[rawP.toLowerCase()] || map.get(rawP) || lowerMap.get(rawP.toLowerCase()) || rawP);
            }

            match = normalized.match(/^System\\s+default\\s*\\(([^()]{1,80})\\)$/i);
            if (match) return "系统默认 (" + match[1] + ")";

            match = normalized.match(/^Remove\\s+(.{1,80})\\s+from\\s+Recent$/i);
            if (match) return "从最近列表中移除 " + match[1];

            match = normalized.match(/^Search\\s+Google\\s+for\\s+["“](.+?)["”]$/i);
            if (match) return "在 Google 中搜索“" + match[1] + "”";

            match = normalized.match(/^Unfold\\s+lines\\s+(\\d+)\\s*-\\s*(\\d+)$/i);
            if (match) return "展开第 " + match[1] + "-" + match[2] + " 行";

            match = normalized.match(/^Checked\\s+out\\s+in\\s+(.+)$/i);
            if (match && match[1].length <= 120) return "已检出至 " + match[1];

            match = normalized.match(/^Detached\\s+at\\s+([0-9a-f]{6,40})$/i);
            if (match) return "分离头指针于 " + match[1];

            match = normalized.match(/^Message\\s+from\\s+(.+)$/i);
            if (match && match[1].length <= 80) return "来自 " + match[1] + " 的消息";

            match = normalized.match(/^(Messaging|Messaged)\\s+(.+)$/i);
            if (match && match[2].length <= 80) return (/^messaging$/i.test(match[1]) ? "正在向 " : "已向 ") + match[2] + " 发送消息";

            match = normalized.match(/^The\\s+(.+?)\\s+MCP\\s+server\\s+requires\\s+configuration\\s+parameters\\s+before\\s+it\\s+can\\s+be\\s+started\\.?$/i);
            if (match) return match[1] + " MCP 服务器在启动前需要填写配置参数。";

            match = normalized.match(/^This\\s+window's\\s+agents,\\s*files,\\s*and\\s+terminals\\s+are\\s+on\\s+(.+?)\\.?$/i);
            if (match) return "此窗口的智能体、文件与终端均运行于 " + match[1] + "。";

            match = normalized.match(/^A\\s+file\\s+already\\s+exists\\s+at\\s+(.+?)\\.?$/i);
            if (match) return "路径 " + match[1] + " 处已存在同名文件。";

            match = normalized.match(/^Cannot\\s+add\\s+folder:\\s*["“](.+?)["”]\\s+is\\s+not\\s+a\\s+valid\\s+folder\\s+location\\.?$/i);
            if (match) return "无法添加文件夹：“" + match[1] + "”不是有效的文件夹路径。";

            match = normalized.match(/^Install\\s+folder\\s+["“](.+?)["”]\\s+is\\s+already\\s+in\\s+use$/i);
            if (match) return "安装目录“" + match[1] + "”已被占用";

            match = normalized.match(/^Review\\s+(.+?)\\s+before\\s+installing$/i);
            if (match && match[1].length <= 80) return "安装前请先审阅 " + match[1];

            match = normalized.match(/^Help\\s+us\\s+improve\\s+(.+?)\\.?$/i);
            if (match && match[1].length <= 60) return "帮助我们改进 " + match[1] + "。";

            match = normalized.match(/^App\\s+view\\s+for\\s+(.+)$/i);
            if (match && match[1].length <= 80) return match[1] + " 应用视图";

            // Antigravity 2.37 dynamic templates (reactions, mentions, remote automation, plugin/theme apply, link titles)
            match = normalized.match(/^React\\s+with\\s+(.{1,24})$/i);
            if (match) return "添加 " + match[1] + " 回应";

            match = normalized.match(/^(\\d+)\\s+others$/i);
            if (match) return "另外 " + match[1] + " 人";

            match = normalized.match(/^(\\d+)\\s+people$/i);
            if (match) return match[1] + " 人";

            match = normalized.match(/^Edit\\s+(.{1,80})\\s+in\\s+chat$/i);
            if (match) return "在对话中编辑 " + match[1];

            match = normalized.match(/^Add\\s*&\\s*apply\\s+(.{1,80})$/i);
            if (match) return "添加并应用 " + match[1];

            match = normalized.match(/^Enable\\s*&\\s*apply\\s+(.{1,80})$/i);
            if (match) return "启用并应用 " + match[1];

            match = normalized.match(/^Retry\\s+loading\\s+sign-in\\s+for\\s+(.{1,80})$/i);
            if (match) return "重试加载 " + match[1] + " 登录";

            match = normalized.match(/^(Adding|Enabling)\\s+(.{1,80}?)(\\s*(?:\\.{3}|…))?$/i);
            if (match && !map.has(normalized) && !lowerMap.has(normalized.toLowerCase()) && !/^a\\s+/i.test(match[2])) {
                const verb = /^adding$/i.test(match[1]) ? "正在添加 " : "正在启用 ";
                return verb + match[2] + (match[3] ? "…" : "");
            }

            const formatLinkKindZh = (rawKind) => {
                const k = norm(rawKind);
                const lower = k.toLowerCase();
                if (lower === 'google drive file') return ' Google 云端硬盘文件';
                if (lower === 'google drive link') return ' Google 云端硬盘链接';
                if (lower === 'google doc') return ' Google 文档';
                if (lower === 'google sheet') return ' Google 表格';
                if (lower === 'google slides') return ' Google 幻灯片';
                if (lower === 'file') return '文件';
                if (lower === 'document') return '文档';
                if (lower === 'page') return '页面';
                if (lower === 'link') return '链接';
                if (lower === 'thread') return '话题';
                return ' ' + k + ' ';
            };

            match = normalized.match(/^Couldn't\\s+fetch\\s+the\\s+(.{1,60}?)'s\\s+title\\.(?:\\s+The\\s+link\\s+was\\s+kept\\s+as-is\\.)?$/i);
            if (match && !map.has(normalized)) {
                const hasKept = /kept\\s+as-is/i.test(normalized);
                return "无法获取此" + formatLinkKindZh(match[1]).replace(/\\s+$/, '') + "的标题" + (hasKept ? "，已保留原链接。" : "。");
            }

            match = normalized.match(/^Couldn't\\s+load\\s+(.{1,60}?)\\s+title$/i);
            if (match && !map.has(normalized)) return "无法加载" + formatLinkKindZh(match[1]).replace(/\\s+$/, '') + "标题";

            match = normalized.match(/^Timed\\s+out\\s+fetching\\s+the\\s+(.{1,60}?)'s\\s+title\\.(?:\\s+The\\s+link\\s+was\\s+kept\\s+as-is\\.)?$/i);
            if (match && !map.has(normalized)) {
                const hasKept = /kept\\s+as-is/i.test(normalized);
                return "获取此" + formatLinkKindZh(match[1]).replace(/\\s+$/, '') + "的标题超时" + (hasKept ? "，已保留原链接。" : "。");
            }

            match = normalized.match(/^You\\s+don't\\s+have\\s+access\\s+to\\s+this\\s+(.{1,60}?),\\s+so\\s+its\\s+title\\s+couldn't\\s+be\\s+added\\.?$/i);
            if (match && !map.has(normalized)) return "您没有访问此" + formatLinkKindZh(match[1]).replace(/\\s+$/, '') + "的权限，因此无法添加其标题。";

            if (node && node.nodeType === Node.ELEMENT_NODE) {
                match = normalized.match(/^Project:\\s*(.+)$/i);
                if (match && match[1].length <= 100) return "项目：" + match[1];

                const modelAttrTrans = getModelSelectorUiTranslation(node, normalized);
                if (modelAttrTrans) return modelAttrTrans;
            }
        }

        return null;
    }

    function getProjectConversationCountTranslation(value) {
        const normalized = norm(value);
        let match = normalized.match(/^(\\d+)\\s+(?:active conversations?|个活跃会话)(?:\\s*(?:and|及)\\s*(\\d+)\\s+(?:archived conversations?|个已归档会话))?$/i);
        if (match) {
            let result = match[1] + " 个活跃会话";
            if (match[2]) result += "及 " + match[2] + " 个已归档会话";
            return result;
        }

        match = normalized.match(/^(\\d+)\\s+(?:archived conversations?|个已归档会话)$/i);
        return match ? match[1] + " 个已归档会话" : null;
    }

    function getProjectDeleteSummaryTranslation(value) {
        const normalized = norm(value);
        const match = normalized.match(/^(?:Permanently delete|永久删除)\\s+(.{1,200}?)\\s*(?:including|，?包含)\\s+((?:\\d+\\s+(?:active conversations?|个活跃会话)(?:\\s*(?:and|及)\\s*\\d+\\s+(?:archived conversations?|个已归档会话))?)|(?:\\d+\\s+(?:archived conversations?|个已归档会话)))[.。]?$/i);
        if (!match) return null;

        const countTranslation = getProjectConversationCountTranslation(match[2]);
        return countTranslation ? "永久删除 " + match[1] + "，包含 " + countTranslation : null;
    }

    function translateProjectDeleteSummary(element) {
        if (!element) return false;

        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType === Node.ELEMENT_NODE &&
                current.tagName?.toUpperCase() === 'SPAN' &&
                !isInBlockedZone(current)) {
                const textNodes = collectTextNodes(current).filter(textNode => !isInBlockedZone(textNode));
                const wholeTranslation = getProjectDeleteSummaryTranslation(
                    textNodes.map(textNode => textNode.nodeValue || '').join('')
                );
                if (wholeTranslation) {
                    const prefixIndex = textNodes.findIndex(textNode => /^(?:Permanently delete|永久删除)$/i.test(norm(textNode.nodeValue)));
                    const includingIndex = textNodes.findIndex((textNode, index) => {
                        return index > prefixIndex && /^(?:including|，?包含)$/i.test(norm(textNode.nodeValue));
                    });
                    const countIndex = textNodes.findIndex((textNode, index) => {
                        return index > includingIndex && !!getProjectConversationCountTranslation(textNode.nodeValue);
                    });
                    if (prefixIndex < 0 || includingIndex < 0 || countIndex < 0) return false;

                    const hasProjectName = textNodes.slice(prefixIndex + 1, includingIndex)
                        .some(textNode => norm(textNode.nodeValue));
                    if (!hasProjectName) return false;

                    replaceTextNode(textNodes[prefixIndex], "永久删除");
                    replaceTextNode(textNodes[includingIndex], "，包含 ");
                    replaceTextNode(textNodes[countIndex], getProjectConversationCountTranslation(textNodes[countIndex].nodeValue));

                    const punctuationNode = textNodes.slice(countIndex + 1)
                        .find(textNode => /^[.。]$/.test(norm(textNode.nodeValue)));
                    if (punctuationNode) replaceTextNode(punctuationNode, "");
                    return true;
                }
            }
            current = current.parentElement || (current.parentNode && current.parentNode.host);
        }
        return false;
    }

    function translatePermanentlyDeleteNotice(element) {
        if (!element) return false;

        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType === Node.ELEMENT_NODE && !isInBlockedZone(current)) {
                const textNodes = collectTextNodes(current).filter(textNode => !isInBlockedZone(textNode));
                if (textNodes.length > 0) {
                    const rawText = textNodes.map(tn => tn.nodeValue || '').join('');
                    const normalized = norm(rawText);

                    const activeAndArchivedMatch = normalized.match(/^(?:This will permanently delete|这将永久删除)\\s+(\\d+)\\s+(?:active (?:conversations?|chats?)|个活跃会话)\\s*(?:and|及)\\s*(\\d+)\\s+(?:archived (?:conversations?|chats?)|个已归档会话)\\s*(?:within it[.。]?)?$/i);
                    const activeOnlyMatch = normalized.match(/^(?:This will permanently delete|这将永久删除)\\s+(\\d+)\\s+(?:active (?:conversations?|chats?)|个活跃会话)\\s*(?:within it[.。]?)?$/i);
                    const archivedOnlyMatch = normalized.match(/^(?:This will permanently delete|这将永久删除)\\s+(\\d+)\\s+(?:archived (?:conversations?|chats?)|个已归档会话)\\s*(?:within it[.。]?)?$/i);

                    if (activeAndArchivedMatch) {
                        const activeCount = activeAndArchivedMatch[1];
                        const archivedCount = activeAndArchivedMatch[2];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将永久删除 " + activeCount + " 个活跃会话及 " + archivedCount + " 个已归档会话");
                        }
                        const firstCountIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === activeCount || val.startsWith(activeCount + " ");
                        });
                        const secondCountIndex = firstCountIndex >= 0
                            ? textNodes.findIndex((tn, idx) => {
                                if (idx <= firstCountIndex) return false;
                                const val = norm(tn.nodeValue);
                                return val === archivedCount || val.startsWith(archivedCount + " ");
                            })
                            : -1;
                        if (firstCountIndex >= 0 && secondCountIndex > firstCountIndex) {
                            let changed = replaceTextNode(textNodes[0], "这将永久删除 ");
                            for (let i = 1; i < firstCountIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const firstIsIsolated = norm(textNodes[firstCountIndex].nodeValue) === activeCount;
                            if (firstIsIsolated) {
                                changed = replaceTextNode(textNodes[firstCountIndex + 1], " 个活跃会话及 ") || changed;
                                for (let i = firstCountIndex + 2; i < secondCountIndex; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            } else {
                                changed = replaceTextNode(textNodes[firstCountIndex], activeCount + " 个活跃会话及 ") || changed;
                                for (let i = firstCountIndex + 1; i < secondCountIndex; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            const secondIsIsolated = norm(textNodes[secondCountIndex].nodeValue) === archivedCount;
                            if (secondIsIsolated) {
                                if (secondCountIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[secondCountIndex + 1], " 个已归档会话") || changed;
                                    for (let i = secondCountIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[secondCountIndex], archivedCount + " 个已归档会话") || changed;
                                for (let i = secondCountIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    } else if (activeOnlyMatch) {
                        const activeCount = activeOnlyMatch[1];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将永久删除 " + activeCount + " 个活跃会话");
                        }
                        const countIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === activeCount || val.startsWith(activeCount + " ");
                        });
                        if (countIndex >= 0) {
                            let changed = replaceTextNode(textNodes[0], "这将永久删除 ");
                            for (let i = 1; i < countIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const isIsolated = norm(textNodes[countIndex].nodeValue) === activeCount;
                            if (isIsolated) {
                                if (countIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[countIndex + 1], " 个活跃会话") || changed;
                                    for (let i = countIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[countIndex], activeCount + " 个活跃会话") || changed;
                                for (let i = countIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    } else if (archivedOnlyMatch) {
                        const archivedCount = archivedOnlyMatch[1];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将永久删除 " + archivedCount + " 个已归档会话");
                        }
                        const countIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === archivedCount || val.startsWith(archivedCount + " ");
                        });
                        if (countIndex >= 0) {
                            let changed = replaceTextNode(textNodes[0], "这将永久删除 ");
                            for (let i = 1; i < countIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const isIsolated = norm(textNodes[countIndex].nodeValue) === archivedCount;
                            if (isIsolated) {
                                if (countIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[countIndex + 1], " 个已归档会话") || changed;
                                    for (let i = countIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[countIndex], archivedCount + " 个已归档会话") || changed;
                                for (let i = countIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    }
                }
            }
            current = current.parentElement || (current.parentNode && current.parentNode.host);
        }
        return false;
    }

    function translateArchiveNotice(element) {
        if (!element) return false;

        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType === Node.ELEMENT_NODE && !isInBlockedZone(current)) {
                const textNodes = collectTextNodes(current).filter(textNode => !isInBlockedZone(textNode));
                if (textNodes.length > 0) {
                    const rawText = textNodes.map(tn => tn.nodeValue || '').join('');
                    const normalized = norm(rawText);

                    const activeAndArchivedMatch = normalized.match(/^(?:This will archive|这将归档)\\s+(\\d+)\\s*(?:active (?:conversations?|chats?)|个活跃会话)\\s*(?:and|及)\\s*(\\d+)\\s*(?:archived (?:conversations?|chats?)|个已归档会话)\\s*(?:within it[.。]?)?$/i);
                    const activeOnlyMatch = normalized.match(/^(?:This will archive|这将归档)\\s+(\\d+)\\s*(?:active (?:conversations?|chats?)|个活跃会话)\\s*(?:within it[.。]?)?$/i);
                    const archivedOnlyMatch = normalized.match(/^(?:This will archive|这将归档)\\s+(\\d+)\\s*(?:archived (?:conversations?|chats?)|个已归档会话)\\s*(?:within it[.。]?)?$/i);
                    const countOnlyMatch = normalized.match(/^(?:This will archive|这将归档)\\s+(\\d+)\\s*(?:conversations?|chats?|会话s?|个会话)\\s*(?:within it[.。]?)?$/i);

                    if (activeAndArchivedMatch) {
                        const activeCount = activeAndArchivedMatch[1];
                        const archivedCount = activeAndArchivedMatch[2];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将归档其中的 " + activeCount + " 个活跃会话及 " + archivedCount + " 个已归档会话");
                        }
                        const firstCountIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === activeCount || val.startsWith(activeCount + " ");
                        });
                        const secondCountIndex = firstCountIndex >= 0
                            ? textNodes.findIndex((tn, idx) => {
                                if (idx <= firstCountIndex) return false;
                                const val = norm(tn.nodeValue);
                                return val === archivedCount || val.startsWith(archivedCount + " ");
                            })
                            : -1;
                        if (firstCountIndex >= 0 && secondCountIndex > firstCountIndex) {
                            let changed = replaceTextNode(textNodes[0], "这将归档其中的 ");
                            for (let i = 1; i < firstCountIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const firstIsIsolated = norm(textNodes[firstCountIndex].nodeValue) === activeCount;
                            if (firstIsIsolated) {
                                changed = replaceTextNode(textNodes[firstCountIndex + 1], " 个活跃会话及 ") || changed;
                                for (let i = firstCountIndex + 2; i < secondCountIndex; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            } else {
                                changed = replaceTextNode(textNodes[firstCountIndex], activeCount + " 个活跃会话及 ") || changed;
                                for (let i = firstCountIndex + 1; i < secondCountIndex; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            const secondIsIsolated = norm(textNodes[secondCountIndex].nodeValue) === archivedCount;
                            if (secondIsIsolated) {
                                if (secondCountIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[secondCountIndex + 1], " 个已归档会话") || changed;
                                    for (let i = secondCountIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[secondCountIndex], archivedCount + " 个已归档会话") || changed;
                                for (let i = secondCountIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    } else if (activeOnlyMatch) {
                        const activeCount = activeOnlyMatch[1];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将归档其中的 " + activeCount + " 个活跃会话");
                        }
                        const countIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === activeCount || val.startsWith(activeCount + " ");
                        });
                        if (countIndex >= 0) {
                            let changed = replaceTextNode(textNodes[0], "这将归档其中的 ");
                            for (let i = 1; i < countIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const isIsolated = norm(textNodes[countIndex].nodeValue) === activeCount;
                            if (isIsolated) {
                                if (countIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[countIndex + 1], " 个活跃会话") || changed;
                                    for (let i = countIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[countIndex], activeCount + " 个活跃会话") || changed;
                                for (let i = countIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    } else if (archivedOnlyMatch) {
                        const archivedCount = archivedOnlyMatch[1];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将归档其中的 " + archivedCount + " 个已归档会话");
                        }
                        const countIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === archivedCount || val.startsWith(archivedCount + " ");
                        });
                        if (countIndex >= 0) {
                            let changed = replaceTextNode(textNodes[0], "这将归档其中的 ");
                            for (let i = 1; i < countIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const isIsolated = norm(textNodes[countIndex].nodeValue) === archivedCount;
                            if (isIsolated) {
                                if (countIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[countIndex + 1], " 个已归档会话") || changed;
                                    for (let i = countIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[countIndex], archivedCount + " 个已归档会话") || changed;
                                for (let i = countIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    } else if (countOnlyMatch) {
                        const count = countOnlyMatch[1];
                        if (textNodes.length === 1) {
                            return replaceTextNode(textNodes[0], "这将归档其中的 " + count + " 个会话");
                        }
                        const countIndex = textNodes.findIndex(tn => {
                            const val = norm(tn.nodeValue);
                            return val === count || val.startsWith(count + " ") || val.startsWith(count + "会话");
                        });
                        if (countIndex >= 0) {
                            let changed = replaceTextNode(textNodes[0], "这将归档其中的 ");
                            for (let i = 1; i < countIndex; i++) {
                                changed = replaceTextNode(textNodes[i], "") || changed;
                            }
                            const countNodeVal = norm(textNodes[countIndex].nodeValue);
                            const isIsolated = countNodeVal === count;
                            if (isIsolated) {
                                if (countIndex + 1 < textNodes.length) {
                                    changed = replaceTextNode(textNodes[countIndex + 1], " 个会话") || changed;
                                    for (let i = countIndex + 2; i < textNodes.length; i++) {
                                        changed = replaceTextNode(textNodes[i], "") || changed;
                                    }
                                }
                            } else {
                                changed = replaceTextNode(textNodes[countIndex], count + " 个会话") || changed;
                                for (let i = countIndex + 1; i < textNodes.length; i++) {
                                    changed = replaceTextNode(textNodes[i], "") || changed;
                                }
                            }
                            return changed;
                        }
                    }
                }
            }
            current = current.parentElement || (current.parentNode && current.parentNode.host);
        }
        return false;
    }

    function translateLegalHelpNotice(element) {
        if (!element) return false;

        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType === Node.ELEMENT_NODE && !isInBlockedZone(current)) {
                const cText = getBoundedTextContent(current, 24, 320);
                if (cText === null) break;
                if (cText.length <= 300 &&
                    /(?:Visit|访问)\\s*(?:Legal Help|法律帮助)/i.test(cText) &&
                    /(?:to ask for content changes for legal reasons|出于法律原因)/i.test(cText)) {
                    const textNodes = collectTextNodes(current).filter(tn => !isInBlockedZone(tn));
                    if (textNodes.length === 0) return false;

                    let changed = false;
                    for (let i = 0; i < textNodes.length; i++) {
                        const tn = textNodes[i];
                        const val = tn.nodeValue || '';
                        const valN = norm(val);

                        if (/^Visit$/i.test(valN)) {
                            changed = replaceTextNode(tn, "若出于法律原因需要申请更改内容，请访问 ") || changed;
                        } else if (/^Legal Help$/i.test(valN)) {
                            changed = replaceTextNode(tn, "法律帮助") || changed;
                        } else if (/^to ask for content changes for legal reasons[.。]?$/i.test(valN)) {
                            changed = replaceTextNode(tn, " 页面") || changed;
                        } else if (/^Visit Legal Help to ask for content changes for legal reasons[.。]?$/i.test(valN)) {
                            changed = replaceTextNode(tn, "若出于法律原因需要申请更改内容，请访问法律帮助页面") || changed;
                        }
                    }
                    if (changed) return true;
                }
            }
            current = current.parentElement || (current.parentNode && current.parentNode.host);
        }
        return false;
    }

    function translatePlanCommandAlert(element) {
        if (!element) return false;

        let alertContainer = null;
        let current = element.nodeType === Node.TEXT_NODE ? element.parentElement : element;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType === Node.ELEMENT_NODE && !isInBlockedZone(current)) {
                if (current.getAttribute?.('data-testid') === 'plan-command-fyi-alert') {
                    alertContainer = current;
                    break;
                }
                const cText = getBoundedTextContent(current, 24, 260);
                if (cText === null) break;
                if (cText.length <= 250 &&
                    /(?:Type|类型|键入)\\s*\\/\\s*(?:and\\s+select|并选择)\\s*plan/i.test(cText) &&
                    /(?:to have the agent generate a plan|让智能体生成计划)/i.test(cText)) {
                    alertContainer = current;
                    break;
                }
            }
            current = current.parentElement || (current.parentNode && current.parentNode.host);
        }

        if (!alertContainer) return false;

        const span = alertContainer.querySelector('span') || alertContainer;
        const allTextNodes = collectTextNodes(span);
        if (allTextNodes.length === 0) return false;

        let idxSlash = -1;
        let idxPlan = -1;
        for (let i = 0; i < allTextNodes.length; i++) {
            const tn = allTextNodes[i];
            const parentTag = tn.parentElement?.tagName?.toUpperCase();
            const val = (tn.nodeValue || '').trim();
            if (parentTag === 'CODE' && val === '/' && idxSlash === -1) {
                idxSlash = i;
            } else if (parentTag === 'CODE' && /^plan$/i.test(val) && idxSlash !== -1 && idxPlan === -1) {
                idxPlan = i;
            }
        }

        if (idxSlash === -1 || idxPlan === -1 || idxSlash >= idxPlan) return false;

        let changed = false;

        const beforeNodes = allTextNodes.slice(0, idxSlash);
        if (beforeNodes.length > 0) {
            if (beforeNodes[0].nodeValue !== '键入 ') {
                changed = replaceTextNode(beforeNodes[0], '键入 ') || changed;
            }
            for (let i = 1; i < beforeNodes.length; i++) {
                if (beforeNodes[i].nodeValue !== '') {
                    changed = replaceTextNode(beforeNodes[i], '') || changed;
                }
            }
        }

        const middleNodes = allTextNodes.slice(idxSlash + 1, idxPlan);
        if (middleNodes.length > 0) {
            if (middleNodes[0].nodeValue !== ' 并选择 ') {
                changed = replaceTextNode(middleNodes[0], ' 并选择 ') || changed;
            }
            for (let i = 1; i < middleNodes.length; i++) {
                if (middleNodes[i].nodeValue !== '') {
                    changed = replaceTextNode(middleNodes[i], '') || changed;
                }
            }
        }

        const afterNodes = allTextNodes.slice(idxPlan + 1);
        if (afterNodes.length > 0) {
            if (afterNodes[0].nodeValue !== '，即可让智能体生成计划') {
                changed = replaceTextNode(afterNodes[0], '，即可让智能体生成计划') || changed;
            }
            for (let i = 1; i < afterNodes.length; i++) {
                if (afterNodes[i].nodeValue !== '') {
                    changed = replaceTextNode(afterNodes[i], '') || changed;
                }
            }
        }

        return changed;
    }

    function getCustomizationBudgetTranslation(value) {
        const match = norm(value).match(/^(\\d+(?:\\.\\d+)?)%\\s+of the customization budget is available[.。]?$/i);
        return match ? match[1] + "% 的个性化定制预算可用" : null;
    }

    function getArtifactFileCountTranslation(value) {
        const match = norm(value).match(/^Artifacts\\s*\\((\\d+)\\s+Files?\\s+for\\s+Conversation\\)$/i);
        return match ? "交付件（本会话有 " + match[1] + " 个文件）" : null;
    }

    function getCommandInputStatusTranslation(value) {
        const match = norm(value).match(/^(Rejected sending|Sent|Suggested sending|Error sending|Sending)\\s+(termination request|input)\\s+to command$/i);
        if (!match) return null;

        const item = match[2].toLowerCase() === "termination request" ? "终止请求" : "输入";
        switch (match[1].toLowerCase()) {
            case "rejected sending": return "已拒绝向命令发送" + item;
            case "sent": return "已向命令发送" + item;
            case "suggested sending": return "建议向命令发送" + item;
            case "error sending": return "向命令发送" + item + "时出错";
            case "sending": return "正在向命令发送" + item;
            default: return null;
        }
    }

    function translateDynamicSubagentStatusContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0 || textNodes.some(textNode => isInBlockedZone(textNode))) return false;
        const original = textNodes.map(textNode => textNode.nodeValue || '').join('');
        const translated = getDynamicSubagentStatusTranslation(original);
        if (!translated || norm(original) === translated) return false;

        if (Array.from(element.children || []).some(child => {
            return !!getDynamicSubagentStatusTranslation(child.textContent || '');
        })) return false;

        const killedMatch = norm(original).match(/^(?:Killed|已中止)\\s+(\\d+)\\s+subagents?(?:\\s*([>›❯〉→]))?$/i);
        if (killedMatch && textNodes.length > 1) {
            const countIndex = textNodes.findIndex(textNode => /^\\s*\\d+\\s*$/.test(textNode.nodeValue || ''));
            if (countIndex > 0) {
                const prefixIndex = textNodes.findIndex((textNode, index) => {
                    return index < countIndex && /^(?:Killed|已中止)$/i.test(norm(textNode.nodeValue || ''));
                });
                const suffixIndex = textNodes.findIndex((textNode, index) => {
                    return index > countIndex && /^subagents?(?:\\s*[>›❯〉→])?$/i.test(norm(textNode.nodeValue || ''));
                });
                if (prefixIndex >= 0 && suffixIndex >= 0) {
                    const hasSeparateMarker = textNodes.some((textNode, index) => {
                        return index > suffixIndex && /^[>›❯〉→]$/.test(norm(textNode.nodeValue || ''));
                    });
                    for (let i = 0; i < textNodes.length; i++) {
                        const nodeText = norm(textNodes[i].nodeValue || '');
                        if (i === prefixIndex) replaceTextNode(textNodes[i], "已中止 ");
                        else if (i === countIndex) replaceTextNode(textNodes[i], killedMatch[1]);
                        else if (i === suffixIndex) replaceTextNode(textNodes[i], " 个子智能体" + (killedMatch[2] && !hasSeparateMarker ? " " + killedMatch[2] : ""));
                        else if (/^[>›❯〉→]$/.test(nodeText)) replaceTextNode(textNodes[i], " " + nodeText);
                        else replaceTextNode(textNodes[i], '');
                    }
                    return true;
                }
            }

            const countWithUnitIndex = textNodes.findIndex(textNode => /^\\s*\\d+\\s+subagents?(?:\\s*[>›❯〉→])?\\s*$/i.test(textNode.nodeValue || ''));
            if (countWithUnitIndex > 0) {
                const prefixIndex = textNodes.findIndex((textNode, index) => {
                    return index < countWithUnitIndex && /^(?:Killed|已中止)$/i.test(norm(textNode.nodeValue || ''));
                });
                if (prefixIndex >= 0) {
                    const hasSeparateMarker = textNodes.some((textNode, index) => {
                        return index > countWithUnitIndex && /^[>›❯〉→]$/.test(norm(textNode.nodeValue || ''));
                    });
                    for (let i = 0; i < textNodes.length; i++) {
                        const nodeText = norm(textNodes[i].nodeValue || '');
                        if (i === prefixIndex) replaceTextNode(textNodes[i], "已中止");
                        else if (i === countWithUnitIndex) replaceTextNode(textNodes[i], " " + killedMatch[1] + " 个子智能体" + (killedMatch[2] && !hasSeparateMarker ? " " + killedMatch[2] : ""));
                        else if (/^[>›❯〉→]$/.test(nodeText)) replaceTextNode(textNodes[i], " " + nodeText);
                        else replaceTextNode(textNodes[i], '');
                    }
                    return true;
                }
            }
        }

        const combinedRunMatch = norm(original).match(/^(\\d+)\\s+subagents?\\s*\\/\\s*tasks?\\s+running$/i);
        const countIndex = combinedRunMatch
            ? textNodes.findIndex(textNode => /^\\s*\\d+\\s*$/.test(textNode.nodeValue || ''))
            : -1;
        if (countIndex >= 0 && textNodes.length > 1) {
            const suffixIndex = textNodes.findIndex((textNode, index) => {
                return index > countIndex && norm(textNode.nodeValue || '');
            });
            if (suffixIndex >= 0) {
                for (let i = 0; i < textNodes.length; i++) {
                    if (i === countIndex) replaceTextNode(textNodes[i], combinedRunMatch[1]);
                    else if (i === suffixIndex) replaceTextNode(textNodes[i], " 个子智能体/任务正在运行");
                    else replaceTextNode(textNodes[i], '');
                }
                return true;
            }
        }

        replaceTextNode(textNodes[0], translated);
        for (let i = 1; i < textNodes.length; i++) replaceTextNode(textNodes[i], '');
        return true;
    }

    function translateBusinessSsoOrDivider(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        if (element.tagName.toUpperCase() !== 'SPAN' || norm(element.textContent) !== 'OR') return false;

        const className = typeof element.className === 'string' ? element.className : '';
        const hasClass = (classes, classToken) => new RegExp('(?:^|\\\\s)' + classToken + '(?:\\\\s|$)').test(classes);
        if (!hasClass(className, 'uppercase') || !hasClass(className, 'select-none')) return false;

        const parent = element.parentElement;
        if (!parent) return false;
        const dividerCount = Array.from(parent.children || []).filter(sibling => {
            if (!sibling || sibling === element || sibling.tagName?.toUpperCase() !== 'DIV') return false;
            const siblingClasses = typeof sibling.className === 'string' ? sibling.className : '';
            return hasClass(siblingClasses, 'flex-1') && hasClass(siblingClasses, 'h-px');
        }).length;
        if (dividerCount !== 2) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length !== 1) return false;
        replaceTextNode(textNodes[0], '或');
        return true;
    }

    function translateSettingOverrides(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const rawText = element.textContent || '';
        if (!/(?:Modified\\s+in|Also\\s+modified\\s+in|修改于|也修改于)/i.test(rawText)) return false;

        let targetContainer = null;
        let current = element;
        for (let depth = 0; current && depth < 4; depth++) {
            if (current === document.body || current === document.documentElement) break;
            if (current.nodeType === Node.ELEMENT_NODE &&
                /(?:^|\\s)inline-block(?:\\s|$)/.test(current.className || '') &&
                /(?:Modified\\s+in|Also\\s+modified\\s+in|修改于|也修改于)/i.test(getBoundedTextContent(current, 32, 320) || '')) {
                targetContainer = current;
                break;
            }
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        if (!targetContainer) {
            targetContainer = element;
        }

        const textNodes = collectTextNodes(targetContainer);
        if (textNodes.length === 0) return false;

        const prefixIndex = textNodes.findIndex(node => /^(?:Also\\s+modified|Modified)\\s+in$/i.test(norm(node.nodeValue)));
        const alreadyPrefixIndex = prefixIndex >= 0 ? prefixIndex : textNodes.findIndex(node => /^(?:也修改于|修改于)$/i.test(norm(node.nodeValue)));
        const activePrefixIndex = prefixIndex >= 0 ? prefixIndex : alreadyPrefixIndex;
        if (activePrefixIndex < 0) return false;

        let isAlso = false;
        const prefixVal = norm(textNodes[activePrefixIndex].nodeValue);
        if (/^Also/i.test(prefixVal) || /^也修改于$/i.test(prefixVal)) {
            isAlso = true;
        }

        let translated = false;
        const targetPrefix = (isAlso ? "也修改于" : "修改于") + " ";
        if (textNodes[activePrefixIndex].nodeValue !== targetPrefix) {
            replaceTextNode(textNodes[activePrefixIndex], targetPrefix);
            translated = true;
        }

        for (let i = activePrefixIndex + 1; i < textNodes.length; i++) {
            const tNode = textNodes[i];
            const val = norm(tNode.nodeValue);
            if (!val) continue;

            const countMatch = val.match(/^(\\d+)\\s*(?:projects?|个?项目|workspaces?|个?工作区)\\s*$/i);
            if (countMatch) {
                const countTrans = countMatch[1] + " 个项目";
                if (tNode.nodeValue !== countTrans) {
                    replaceTextNode(tNode, countTrans);
                    translated = true;
                }
                if (i + 1 < textNodes.length) {
                    const nextVal = norm(textNodes[i + 1].nodeValue);
                    if (/^(?:projects?|个?项目|workspaces?|个?工作区)$/i.test(nextVal)) {
                        replaceTextNode(textNodes[i + 1], '');
                        translated = true;
                    }
                }
                break;
            }

            if (/^\\d+$/.test(val) && i + 1 < textNodes.length) {
                const nextVal = norm(textNodes[i + 1].nodeValue);
                if (/^(?:projects?|个?项目|workspaces?|个?工作区)$/i.test(nextVal)) {
                    const countTrans = val + " 个项目";
                    replaceTextNode(tNode, countTrans);
                    replaceTextNode(textNodes[i + 1], '');
                    translated = true;
                    break;
                }
            }

            if (/^untitled\\s+project$/i.test(val)) {
                if (tNode.nodeValue !== '无标题项目') {
                    replaceTextNode(tNode, '无标题项目');
                    translated = true;
                }
                break;
            }

            if (/^outside\\s+of\\s+project$/i.test(val)) {
                if (tNode.nodeValue !== '项目外部') {
                    replaceTextNode(tNode, '项目外部');
                    translated = true;
                }
                break;
            }
        }

        return translated;
    }

    function translateLearnMoreAboutPresetContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const rawText = getBoundedTextContent(element, 16, 160);
        if (!rawText) return false;
        const normText = norm(rawText);
        if (!/^(?:Learn more about|了解更多关于)\\s+(?:Default|Full machine|Turbo mode|Custom|Inherit Global|默认|全机访问|极速模式|自定义|继承全局)/i.test(normText)) {
            return false;
        }

        const textNodes = collectTextNodes(element).filter(tn => !isInBlockedZone(tn));
        if (textNodes.length === 0) return false;

        const presetMap = {
            'default': '默认',
            'full machine': '全机访问',
            'turbo mode': '极速模式',
            'custom': '自定义',
            'inherit global': '继承全局'
        };

        if (textNodes.length === 1) {
            const val = norm(textNodes[0].nodeValue);
            const m = val.match(/^Learn more about\\s+(Default|Full machine|Turbo mode|Custom|Inherit Global)(.*)$/i);
            if (m) {
                const trans = presetMap[m[1].toLowerCase()] || m[1];
                const suffix = m[2] ? (' ' + m[2].trim()) : '';
                return replaceTextNode(textNodes[0], "了解更多关于 " + trans + suffix);
            }
            return false;
        }

        let changed = false;
        let prefixNode = null;
        let presetNode = null;
        let presetTrans = '';

        for (const tn of textNodes) {
            const v = norm(tn.nodeValue);
            if (/^(?:Learn more about|了解更多关于)$/i.test(v)) {
                prefixNode = tn;
            } else if (/^(?:Default|Full machine|Turbo mode|Custom|Inherit Global)$/i.test(v)) {
                presetNode = tn;
                presetTrans = presetMap[v.toLowerCase()] || v;
            } else if (/^(?:默认|全机访问|极速模式|自定义|继承全局)$/i.test(v)) {
                presetNode = tn;
                presetTrans = v;
            }
        }

        if (prefixNode) {
            if (norm(prefixNode.nodeValue) !== "了解更多关于") {
                changed = replaceTextNode(prefixNode, "了解更多关于 ") || changed;
            }
            if (presetNode && presetNode.nodeValue !== presetTrans) {
                changed = replaceTextNode(presetNode, presetTrans) || changed;
            }
            return changed;
        }

        return false;
    }

    function translateProjectPermissionsSubtitle(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        if (element.tagName?.toUpperCase() !== 'SPAN') return false;
        const rawText = element.textContent || '';
        if (rawText.length > 360 || !/(?:Also includes|when working in this|在此(?:项目|工作区)中工作时还包括)/i.test(rawText)) return false;

        const children = Array.from(element.children || []);
        const globalPermSpan = children.find(child => {
            return child.tagName?.toUpperCase() === 'SPAN' &&
                /^(?:Global Permissions|全局权限)$/i.test(norm(child.textContent));
        });
        if (!globalPermSpan) return false;

        const strongEl = children.find(child => child.tagName?.toUpperCase() === 'STRONG');
        const learnMoreLink = children.find(child => child.tagName?.toUpperCase() === 'A');
        const scope = /\\bworkspace\\b|工作区/i.test(rawText) ? "工作区" : "项目";
        const hasAutoPrefix = !!strongEl || /(?:was created for|是为.*自动化创建的)/i.test(rawText);

        let changed = false;
        const globalPermTextNodes = collectTextNodes(globalPermSpan);
        if (globalPermTextNodes.length === 1 && norm(globalPermTextNodes[0].nodeValue) !== "全局权限") {
            changed = replaceTextNode(globalPermTextNodes[0], "全局权限") || changed;
        }
        if (learnMoreLink) {
            const linkTextNodes = collectTextNodes(learnMoreLink);
            if (linkTextNodes.length === 1 && /^Learn more$/i.test(norm(linkTextNodes[0].nodeValue))) {
                changed = replaceTextNode(linkTextNodes[0], "了解更多") || changed;
            }
        }

        const childNodes = Array.from(element.childNodes || []);
        const strongIdx = strongEl ? childNodes.indexOf(strongEl) : -1;
        const globalIdx = childNodes.indexOf(globalPermSpan);
        const linkIdx = learnMoreLink ? childNodes.indexOf(learnMoreLink) : -1;
        if (globalIdx < 0) return false;

        const setRangeText = (startIdx, endIdx, targetText) => {
            let assigned = false;
            for (let i = startIdx; i < endIdx; i++) {
                const node = childNodes[i];
                if (node.nodeType !== Node.TEXT_NODE) continue;
                const val = assigned ? "" : targetText;
                assigned = true;
                changed = replaceTextNode(node, val) || changed;
            }
        };

        if (strongIdx >= 0 && strongIdx < globalIdx) {
            setRangeText(0, strongIdx, "此" + scope + "是为 ");
            setRangeText(strongIdx + 1, globalIdx, " 自动化创建的. 在此" + scope + "中工作时还包括 ");
        } else {
            const prefix = hasAutoPrefix
                ? "此" + scope + "是为自动化创建的. 在此" + scope + "中工作时还包括 "
                : "在此" + scope + "中工作时还包括 ";
            setRangeText(0, globalIdx, prefix);
        }

        if (linkIdx > globalIdx) {
            setRangeText(globalIdx + 1, linkIdx, ". ");
            setRangeText(linkIdx + 1, childNodes.length, "");
        } else {
            setRangeText(globalIdx + 1, childNodes.length, "");
        }

        return changed;
    }

    function translateManagedByAutomationNotice(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        if (element.tagName?.toUpperCase() !== 'SPAN') return false;
        const rawText = element.textContent || '';
        if (rawText.length > 320 || !/(?:is managed by the|can only be deleted by deleting that automation|自动化管理，只能通过删除该自动化来将其删除)/i.test(rawText)) return false;

        const children = Array.from(element.children || []);
        if (children.length !== 1 || children[0].tagName?.toUpperCase() !== 'STRONG') return false;
        const strongEl = children[0];
        const scope = /\\bworkspace\\b|工作区/i.test(rawText) ? "工作区" : "项目";

        const childNodes = Array.from(element.childNodes || []);
        const strongIdx = childNodes.indexOf(strongEl);
        if (strongIdx < 0) return false;

        let changed = false;
        let assignedBefore = false;
        for (let i = 0; i < strongIdx; i++) {
            const node = childNodes[i];
            if (node.nodeType !== Node.TEXT_NODE) continue;
            const val = assignedBefore ? "" : ("此" + scope + "由 ");
            assignedBefore = true;
            changed = replaceTextNode(node, val) || changed;
        }
        let assignedAfter = false;
        for (let i = strongIdx + 1; i < childNodes.length; i++) {
            const node = childNodes[i];
            if (node.nodeType !== Node.TEXT_NODE) continue;
            const val = assignedAfter ? "" : " 自动化管理，只能通过删除该自动化来将其删除";
            assignedAfter = true;
            changed = replaceTextNode(node, val) || changed;
        }
        return changed;
    }

    function translateAutomationScheduleContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const rawText = getBoundedTextContent(element, 16, 120);
        if (!rawText) return false;
        const normText = norm(rawText);

        const pluralDayMatch = normText.match(/^(Mondays|Tuesdays|Wednesdays|Thursdays|Fridays|Saturdays|Sundays)\\s*(?:around|at|在)\\s+(.+)$/i);
        const dayMatch = normText.match(/^(?:Weekly|每周)(?:\\s+on)?\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|星期[一二三四五六日])\\s*(?:around|at|在)\\s+(.+)$/i);
        const match = normText.match(/^(Daily|Weekly|Monthly|每[天周月])\\s+(?:around|at|在)\\s+(.+)$/i);
        if (!match && !dayMatch && !pluralDayMatch) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0) return false;

        let changed = false;
        if (pluralDayMatch) {
            const pluralDayMap = {
                mondays: "星期一", tuesdays: "星期二", wednesdays: "星期三",
                thursdays: "星期四", fridays: "星期五", saturdays: "星期六", sundays: "星期日"
            };
            const chineseDay = pluralDayMap[pluralDayMatch[1].toLowerCase()] || pluralDayMatch[1];
            let clearNextWhitespace = false;
            for (const tn of textNodes) {
                if (clearNextWhitespace && tn.nodeValue && tn.nodeValue.trim() === '') {
                    changed = replaceTextNode(tn, '') || changed;
                    clearNextWhitespace = false;
                    continue;
                }
                clearNextWhitespace = false;
                const val = norm(tn.nodeValue);
                if (!val) continue;
                const fullTrans = getAutomationScheduleTranslation(val);
                if (fullTrans) {
                    changed = replaceTextNode(tn, fullTrans) || changed;
                    continue;
                }
                if (new RegExp('^' + pluralDayMatch[1] + '$', 'i').test(val)) {
                    changed = replaceTextNode(tn, "每周" + chineseDay) || changed;
                } else if (/^(?:around|at)$/i.test(val)) {
                    changed = replaceTextNode(tn, "在 ") || changed;
                    clearNextWhitespace = true;
                }
            }
            return changed;
        }
        if (dayMatch) {
            const dayMap = {
                monday: "星期一", tuesday: "星期二", wednesday: "星期三",
                thursday: "星期四", friday: "星期五", saturday: "星期六", sunday: "星期日"
            };
            const chineseDay = dayMap[dayMatch[1].toLowerCase()] || dayMatch[1];
            let clearNextWhitespace = false;
            for (const tn of textNodes) {
                if (clearNextWhitespace && tn.nodeValue && tn.nodeValue.trim() === '') {
                    changed = replaceTextNode(tn, '') || changed;
                    clearNextWhitespace = false;
                    continue;
                }
                clearNextWhitespace = false;
                const val = norm(tn.nodeValue);
                if (!val) continue;
                const fullTrans = getAutomationScheduleTranslation(val);
                if (fullTrans) {
                    changed = replaceTextNode(tn, fullTrans) || changed;
                    continue;
                }
                const combinedWeeklyMatch = val.match(/^Weekly\\s+on\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i);
                if (combinedWeeklyMatch) {
                    const cDay = dayMap[combinedWeeklyMatch[1].toLowerCase()] || combinedWeeklyMatch[1];
                    changed = replaceTextNode(tn, "每周" + cDay) || changed;
                } else if (/^(?:Weekly(?:\\s+on)?|每周)$/i.test(val)) {
                    changed = replaceTextNode(tn, "每周") || changed;
                } else if (/^on$/i.test(val)) {
                    changed = replaceTextNode(tn, "") || changed;
                    clearNextWhitespace = true;
                } else if (new RegExp('^' + dayMatch[1] + '$', 'i').test(val)) {
                    changed = replaceTextNode(tn, chineseDay) || changed;
                } else if (/^(?:around|at)$/i.test(val)) {
                    changed = replaceTextNode(tn, "在 ") || changed;
                    clearNextWhitespace = true;
                }
            }
            return changed;
        }

        if (match) {
            const freqMap = {
                daily: "每天",
                weekly: "每周",
                monthly: "每月",
                "每天": "每天",
                "每周": "每周",
                "每月": "每月"
            };
            const freq = freqMap[match[1].toLowerCase()] || match[1];
            let clearNextWhitespace = false;
            for (const tn of textNodes) {
                if (clearNextWhitespace && tn.nodeValue && tn.nodeValue.trim() === '') {
                    changed = replaceTextNode(tn, '') || changed;
                    clearNextWhitespace = false;
                    continue;
                }
                clearNextWhitespace = false;
                const val = norm(tn.nodeValue);
                if (!val) continue;
                const fullTrans = getAutomationScheduleTranslation(val);
                if (fullTrans) {
                    changed = replaceTextNode(tn, fullTrans) || changed;
                    continue;
                }
                if (/^(?:Daily|Weekly|Monthly)$/i.test(val)) {
                    changed = replaceTextNode(tn, freq) || changed;
                } else if (/^(?:around|at)$/i.test(val)) {
                    changed = replaceTextNode(tn, "在 ") || changed;
                    clearNextWhitespace = true;
                }
            }
            return changed;
        }
        return false;
    }

    function translateAutomationCustomScheduleUnit(node, valNorm) {
        if (!node || !valNorm || valNorm.length > 16) return null;
        let candidate = null;
        if (/^(?:hour|hours|day|days|week|weeks|month|months)$/i.test(valNorm)) {
            const lower = valNorm.toLowerCase();
            if (lower.startsWith('hour')) candidate = '小时';
            else if (lower.startsWith('day')) candidate = '天';
            else if (lower.startsWith('week')) candidate = '周';
            else if (lower.startsWith('month')) candidate = '月';
        } else {
            const ordinalMatch = valNorm.match(/^([1-9]|[12]\\d|3[01])(?:st|nd|rd|th)$/i);
            if (ordinalMatch) {
                candidate = ordinalMatch[1] + "日";
            } else if (/^last(?:\\s+day)?$/i.test(valNorm)) {
                candidate = "最后一天";
            }
        }
        if (!candidate) return null;

        let isOption = false;
        let curr = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; curr && depth < 4; depth++) {
            const role = curr.getAttribute ? curr.getAttribute('role') : null;
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (role === 'option' || role === 'combobox' || role === 'button' || tag === 'OPTION' || tag === 'BUTTON' || /(?:menuitem|dropdown|select)/i.test(curr.className || '')) {
                isOption = true;
                break;
            }
            curr = curr.parentElement;
        }
        return isOption ? candidate : null;
    }

    // Automation custom-schedule rows ("On [M T W T F S S] at [9:00 AM] GMT+9",
    // "Repeat every [month] on the [1st] at [9:00 AM]"). Prepositions are only
    // translated inside a bounded row that also contains a clock time and a
    // timezone / repeat label, never via the global dictionary.
    function isAutomationScheduleRow(node) {
        if (!node || isContentBodyContainer(node)) return false;
        let curr = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; curr && depth < 5; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const text = getBoundedTextContent(curr, 160, 400);
            if (text === null) break;
            if (/\\d{1,2}:\\d{2}\\s*(?:AM|PM)/i.test(text) && /(?:GMT|UTC|Repeat every|每隔)/i.test(text)) return true;
            curr = curr.parentElement;
        }
        return false;
    }

    function getAutomationScheduleRowWordTranslation(node, valNorm) {
        if (!/^(?:On|on\\s+the|at)$/i.test(valNorm)) return null;
        if (!isAutomationScheduleRow(node)) return null;
        if (/^on\\s+the$/i.test(valNorm)) return "在";
        if (/^at$/i.test(valNorm)) return "的";
        return "星期";
    }

    function getWeekdayLetterTranslation(node, valNorm) {
        if (!node || !/^[MTWFS]$/.test(valNorm)) return null;
        let child = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; child && depth < 3; depth++) {
            const group = child.parentElement;
            if (!group) break;
            const kids = group.children ? Array.from(group.children) : [];
            if (kids.length === 7) {
                const letters = kids.map(k => norm(getBoundedTextContent(k, 6, 4) || ''));
                const index = kids.indexOf(child);
                // Sibling buttons may already be translated, so accept either
                // the English initial or its Chinese weekday at each position.
                const matchesLayout = (en, zh) => letters.every((t, i) => t === en[i] || t === zh[i]);
                const mondayFirst = ["一", "二", "三", "四", "五", "六", "日"];
                const sundayFirst = ["日", "一", "二", "三", "四", "五", "六"];
                if (matchesLayout("MTWTFSS", mondayFirst)) return mondayFirst[index] || null;
                if (matchesLayout("SMTWTFS", sundayFirst)) return sundayFirst[index] || null;
            }
            child = group;
        }
        return null;
    }

    function isInModelSelectorContext(node, key) {
        let curr = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        for (let depth = 0; curr && depth < 12; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const testId = curr.getAttribute ? curr.getAttribute('data-testid') : null;
            if (testId === 'model-selector-panel'
                || testId === 'model-selector-trigger'
                || testId === 'model-selector-effort-group'
                || testId === 'model-selector-effort-option'
                || testId === 'model-quota-refreshing'
                || testId === 'orchestrator-model'
                || testId === 'orchestrator-executor-model'
                || testId === 'orchestrator-picker-effort'
                || testId === 'model-selector-orchestrator'
                || testId === 'model-selector-orchestrator-model') {
                return true;
            }
            if ((curr.id && curr.id.indexOf('orchestrator-picker-value-') === 0)
                || (curr.hasAttribute && curr.hasAttribute('data-effort'))) {
                return true;
            }
            if (key === 'usage' && depth >= 1 && depth <= 4) {
                const boxText = getBoundedTextContent(curr, 24, 320);
                if (boxText && /(?:Refreshing|No quota information available|%\\s*left|剩余|配额限制|limit)/i.test(boxText)) {
                    return true;
                }
            }
            if (curr.querySelector && depth >= 1 && depth <= 6) {
                const role = curr.getAttribute ? curr.getAttribute('role') : null;
                if ((role === 'menu' || role === 'radiogroup' || role === 'listbox')
                    && curr.querySelector('[data-testid="model-selector-effort-option"], [data-testid="orchestrator-picker-effort"]')) {
                    return true;
                }
            }
            curr = curr.parentElement || (curr.getRootNode && curr.getRootNode().host) || null;
        }
        return false;
    }

    const MODEL_ENGLISH_MONTH_MAP = {
        jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
        apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
        aug: 8, august: 8, sep: 9, sept: 9, september: 9,
        oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
    };

    function formatEnglishMonthDay(mon, day, year) {
        const mNum = MODEL_ENGLISH_MONTH_MAP[String(mon || '').replace(/\\.$/, '').toLowerCase()];
        if (!mNum) return null;
        return (year ? year + " 年 " : "") + mNum + " 月 " + Number(day) + " 日";
    }

    const MODEL_EFFORT_MAP = {
        'minimal': "极低",
        'low': "低",
        'medium': "中",
        'high': "高",
        'extra high': "超高",
        'very high': "超高",
        'xhigh': "超高",
        'extra': "超高",
        'max': "最高"
    };
    const MODEL_LABEL_MAP = Object.assign({
        'new': "新",
        'fast': "快速",
        'usage': "配额用量",
        'leaving soon': "即将下线"
    }, MODEL_EFFORT_MAP);
    const MODEL_TRAILING_EFFORT_RE = /^(.+?)(\\s+|\\s*\\()(Extra\\s+High|Very\\s+High|XHigh|Minimal|Low|Medium|High|Extra|Max)(\\))?$/i;
    const MODEL_MON_PATTERN = "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\\\.?";
    const MODEL_DEPRECATION_HINT_RE = /leaving\\s+on|removed\\s+from\\s+antigravity/i;
    const MODEL_ORIG_LEAVING_RE = new RegExp("^The\\\\s+original\\\\s+(.+?)\\\\s+model\\\\s+for\\\\s+advanced\\\\s+workflows\\\\.\\\\s+Leaving\\\\s+on\\\\s+" + MODEL_MON_PATTERN + "\\\\s+(\\\\d{1,2})(?:,\\\\s*(\\\\d{4}))?\\\\.?$", "i");
    const MODEL_USE_BETTER_LEAVING_RE = new RegExp("^Use\\\\s+(.+?)\\\\s+for\\\\s+better\\\\s+quality\\\\s+with\\\\s+lower\\\\s+quota\\\\s+usage\\\\.\\\\s+Leaving\\\\s+on\\\\s+" + MODEL_MON_PATTERN + "\\\\s+(\\\\d{1,2})(?:,\\\\s*(\\\\d{4}))?\\\\.?$", "i");
    const MODEL_REMOVED_ON_RE = new RegExp("^(.+?)\\\\s+will\\\\s+be\\\\s+removed\\\\s+from\\\\s+Antigravity\\\\s+on\\\\s+" + MODEL_MON_PATTERN + "\\\\s+(\\\\d{1,2})(?:,\\\\s*(\\\\d{4}))?\\\\.?$", "i");
    const MODEL_DOT_LEAVING_RE = new RegExp("^(.+?)\\\\.\\\\s+Leaving\\\\s+on\\\\s+" + MODEL_MON_PATTERN + "\\\\s+(\\\\d{1,2})(?:,\\\\s*(\\\\d{4}))?\\\\.?$", "i");
    const MODEL_LEAVING_ON_RE = new RegExp("^Leaving\\\\s+on\\\\s+" + MODEL_MON_PATTERN + "\\\\s+(\\\\d{1,2})(?:,\\\\s*(\\\\d{4}))?\\\\.?$", "i");
    const MODEL_TAG_MATCH_RE = /^(Extra\\s+High|Very\\s+High|XHigh|Minimal|Leaving\\s+Soon|New|Fast|Usage|Low|Medium|High|Extra|Max)(?:\\s*[·•]\\s*(.+))?$/i;

    function replaceTrailingModelEffort(text) {
        const m = String(text || '').match(MODEL_TRAILING_EFFORT_RE);
        if (!m) return text;
        const hasOpen = m[2].includes('(');
        const hasClose = Boolean(m[4]);
        if (hasOpen !== hasClose) return text;
        const mapped = MODEL_EFFORT_MAP[m[3].toLowerCase().replace(/\\s+/g, ' ')];
        if (!mapped) return text;
        return m[1] + m[2] + mapped + (hasClose ? ')' : '');
    }

    function getModelSelectorUiTranslation(node, valNorm) {
        if (!valNorm || valNorm.length > 220) return null;
        const tipMatch = valNorm.match(/^Select\\s+model\\s+with\\s+(.+)$/i);
        if (tipMatch && !isContentBodyContainer(node)) {
            return "使用 " + tipMatch[1] + " 选择模型";
        }
        const curModelMatch = valNorm.match(/^Select\\s+model,\\s*current:\\s*(.+)$/i);
        if (curModelMatch && !isContentBodyContainer(node)) {
            return "选择模型，当前：" + replaceTrailingModelEffort(curModelMatch[1]);
        }
        const orchMatch = valNorm.match(/^Orchestrator\\s*\\(([^)]+)\\)$/i);
        if (orchMatch && !isContentBodyContainer(node)) {
            return "编排器 (" + replaceTrailingModelEffort(orchMatch[1]) + ")";
        }
        const offloadMatch = valNorm.match(/^([A-Za-z0-9.+-]+)\\s+that\\s+may\\s+offload\\s+routine\\s+steps\\s+to\\s+([A-Za-z0-9.+-]+)\\.\\s+Same\\s+\\1-level\\s+quality,\\s+fewer\\s+tokens\\s+used\\.$/);
        if (offloadMatch && !isContentBodyContainer(node)) {
            return "以 " + offloadMatch[1] + " 为主，可能会将常规步骤交由 " + offloadMatch[2] + " 处理. 质量与 " + offloadMatch[1] + " 相当，Token 消耗更少.";
        }
        if (MODEL_DEPRECATION_HINT_RE.test(valNorm) && !isContentBodyContainer(node)) {
            let m = valNorm.match(MODEL_ORIG_LEAVING_RE);
            if (m) {
                const dateZh = formatEnglishMonthDay(m[2], m[3], m[4]);
                if (dateZh) return "适用于进阶工作流的初代 " + m[1] + " 模型，将于 " + dateZh + "下线.";
            }
            m = valNorm.match(MODEL_USE_BETTER_LEAVING_RE);
            if (m) {
                const dateZh = formatEnglishMonthDay(m[2], m[3], m[4]);
                if (dateZh) return "建议改用 " + m[1] + "，效果更佳且配额消耗更低，将于 " + dateZh + "下线.";
            }
            m = valNorm.match(MODEL_REMOVED_ON_RE);
            if (m) {
                const dateZh = formatEnglishMonthDay(m[2], m[3], m[4]);
                if (dateZh) return m[1] + " 将于 " + dateZh + "从 Antigravity 下线移除.";
            }
            m = valNorm.match(MODEL_DOT_LEAVING_RE);
            if (m) {
                const dateZh = formatEnglishMonthDay(m[2], m[3], m[4]);
                if (dateZh) {
                    const pRaw = norm(m[1]);
                    const pTrans = map.get(pRaw) || map.get(pRaw + ".") || lowerMap.get(pRaw.toLowerCase()) || lowerMap.get((pRaw + ".").toLowerCase()) || pRaw;
                    return pTrans.replace(/[.。]+$/, '') + "，将于 " + dateZh + "下线.";
                }
            }
            m = valNorm.match(MODEL_LEAVING_ON_RE);
            if (m) {
                const dateZh = formatEnglishMonthDay(m[1], m[2], m[3]);
                if (dateZh) return "将于 " + dateZh + "下线.";
            }
        }
        const tagMatch = valNorm.match(MODEL_TAG_MATCH_RE);
        if (tagMatch) {
            const key = tagMatch[1].toLowerCase().replace(/\\s+/g, ' ');
            if (tagMatch[2] && (key === 'new' || key === 'fast' || key === 'usage' || key === 'leaving soon')) return null;
            if (!isInModelSelectorContext(node, key)) return null;
            const baseTrans = MODEL_LABEL_MAP[key];
            if (!baseTrans) return null;
            return tagMatch[2] ? baseTrans + " · " + tagMatch[2] : baseTrans;
        }
        const updated = replaceTrailingModelEffort(valNorm);
        if (updated !== valNorm && !isContentBodyContainer(node) && isInModelSelectorContext(node, 'effort')) {
            return updated;
        }
        return null;
    }

    function formatActivityDuration(raw) {
        if (!raw) return raw;
        return String(raw)
            .replace(/(\\d+)\\s*h(?:ours?)?/gi, (m, n) => n + " 小时 ")
            .replace(/(\\d+)\\s*m(?:in(?:ute)?s?)?(?![a-z])/gi, (m, n) => n + " 分 ")
            .replace(/([\\d\\.]+)\\s*s(?:ec(?:ond)?s?)?/gi, (m, n) => n + " 秒")
            .replace(/\\s+/g, ' ')
            .trim();
    }

    const EMPTY_TOOL_ACTIVITY_CTX = Object.freeze({
        inToolGroup: false,
        inToolStep: false,
        inElapsed: false,
        inStepPlan: false,
        inThinkingTrigger: false
    });

    function isInToolActivityContext(node) {
        const startEl = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (!startEl) return EMPTY_TOOL_ACTIVITY_CTX;
        const cacheKey = getCacheEpochKey();
        const cached = toolActivityContextCache.get(startEl);
        if (cached && cached.key === cacheKey) {
            return cached.res;
        }

        const res = {
            inToolGroup: false,
            inToolStep: false,
            inElapsed: false,
            inStepPlan: false,
            inThinkingTrigger: false
        };
        let curr = startEl;
        for (let depth = 0; curr && depth < 18; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const role = curr.getAttribute ? curr.getAttribute('role') : null;
            if (role === 'tooltip' || role === 'menu') {
                toolActivityContextCache.set(startEl, { key: cacheKey, res });
                return res;
            }
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (tag === 'CODE' || tag === 'PRE') {
                toolActivityContextCache.set(startEl, { key: cacheKey, res: EMPTY_TOOL_ACTIVITY_CTX });
                return EMPTY_TOOL_ACTIVITY_CTX;
            }
            const cls = typeof curr.className === 'string' ? curr.className : '';
            if (/(?:^|\\s)(?:font-mono|prose|markdown)(?:\\s|$)/i.test(cls)) {
                toolActivityContextCache.set(startEl, { key: cacheKey, res: EMPTY_TOOL_ACTIVITY_CTX });
                return EMPTY_TOOL_ACTIVITY_CTX;
            }
            const dataUri = curr.getAttribute ? curr.getAttribute('data-uri') : null;
            if (dataUri && /^file:\\/\\//i.test(dataUri)) {
                toolActivityContextCache.set(startEl, { key: cacheKey, res: EMPTY_TOOL_ACTIVITY_CTX });
                return EMPTY_TOOL_ACTIVITY_CTX;
            }
            const testId = curr.getAttribute ? curr.getAttribute('data-testid') : null;
            if (testId === 'user-input-step' || testId === 'planner-response-text') {
                toolActivityContextCache.set(startEl, { key: cacheKey, res: EMPTY_TOOL_ACTIVITY_CTX });
                return EMPTY_TOOL_ACTIVITY_CTX;
            }
            if (testId === 'conversation-view' || testId === 'agent-input-box' || testId === 'agent-response' || (curr.hasAttribute && curr.hasAttribute('data-step-list'))) {
                break;
            }
            if (testId === 'thinking-collapsible-trigger') res.inThinkingTrigger = true;
            if (testId === 'tool-group-collapsible' || testId === 'ephemeral-tool-status' || testId === 'progress-updates-collapsible') {
                res.inToolGroup = true;
            }
            if (!res.inToolGroup && curr.previousElementSibling && isToolGroupHeaderElement(curr.previousElementSibling)) {
                res.inToolGroup = true;
            }
            if (testId === 'view-file-step' || testId === 'run-command-step' || testId === 'mcp-tool-step' || testId === 'browser-subagent-step' || (curr.hasAttribute && curr.hasAttribute('data-step-rows'))) {
                res.inToolStep = true;
            }
            if (testId === 'tool-group-elapsed') res.inElapsed = true;
            if (testId === 'step-plan-chip') res.inStepPlan = true;
            curr = curr.parentElement || (curr.getRootNode && curr.getRootNode().host) || null;
        }
        const finalRes = (!res.inToolGroup && !res.inToolStep && !res.inElapsed && !res.inStepPlan && !res.inThinkingTrigger)
            ? EMPTY_TOOL_ACTIVITY_CTX
            : res;
        toolActivityContextCache.set(startEl, { key: cacheKey, res: finalRes });
        return finalRes;
    }

    function translateActivityHeaderClause(clause) {
        const c = (clause || '').trim();
        if (!c) return null;
        const nounMap = {
            file: "文件", files: "文件",
            folder: "文件夹", folders: "文件夹",
            artifact: "交付件", artifacts: "交付件",
            page: "页面", pages: "页面",
            search: "搜索", searches: "搜索",
            task: "任务", tasks: "任务",
            tool: "工具", tools: "工具",
            rule: "规则", rules: "规则",
            repo: "仓库", repos: "仓库", repository: "仓库", repositories: "仓库",
            image: "图片", images: "图片",
            action: "操作", actions: "操作"
        };
        let m = c.match(/^(Explored|Exploring)(?:\\s+(\\d+))?(?:\\s+(files?|folders?|artifacts?|pages?|search(?:es)?|tasks?|tools?|rules?|repos(?:itories)?|images?|actions?))?$/i);
        if (m) {
            const verb = /^exploring$/i.test(m[1]) ? "正在浏览" : "已浏览";
            const countPart = m[2] ? " " + m[2] + " 个" : "";
            const noun = m[3] ? (nounMap[m[3].toLowerCase()] || m[3]) : "";
            return verb + countPart + noun;
        }
        m = c.match(/^(Ran|Running)(?:\\s+(\\d+))?\\s+(commands?)$/i);
        if (m) {
            const verb = /^running$/i.test(m[1]) ? "正在执行" : "已执行";
            const countPart = m[2] ? " " + m[2] + " 条" : "";
            return verb + countPart + "命令";
        }
        m = c.match(/^(Edited|Editing)(?:\\s+(\\d+))?(?:\\s+(files?|artifacts?))?$/i);
        if (m) {
            const verb = /^editing$/i.test(m[1]) ? "正在编辑" : "已编辑";
            const countPart = m[2] ? " " + m[2] + " 个" : "";
            const noun = m[3] ? (nounMap[m[3].toLowerCase()] || m[3]) : "";
            return verb + countPart + noun;
        }
        return null;
    }

    const TOOL_STEP_PREFIX_MAP = {
        "Analyzed": "已分析",
        "Analyzing": "正在分析",
        "Ran": "已执行",
        "Running": "正在执行",
        "Run": "执行",
        "Edited": "已编辑",
        "Editing": "正在编辑",
        "Created": "已创建",
        "Creating": "正在创建",
        "Deleted": "已删除",
        "Deleting": "正在删除",
        "Searched": "已搜索",
        "Searching": "正在搜索",
        "Read": "已读取",
        "Reading": "正在读取",
        "Read page": "已读取页面",
        "Reading page": "正在读取页面",
        "Created outline": "已生成大纲",
        "Listed": "已列出",
        "Listing": "正在列出",
        "Viewed": "已查看",
        "Rejected": "已拒绝",
        "Canceled": "已取消",
        "Interrupted": "已中断",
        "Errored": "出错",
        "Canceled edit to": "已取消编辑",
        "Canceled creation of": "已取消创建",
        "Canceled deletion of": "已取消删除"
    };

    const THOUGHT_FOR_RE = new RegExp('^Thought\\\\s+for\\\\s+(.+?)(?:\\\\s*(' + EXPLORED_STATUS_SUFFIX + '))?$', 'i');
    const THINKING_FOR_RE = new RegExp('^Thinking\\\\s+for\\\\s+([\\\\d\\\\w\\\\s,.<]+?)(?:\\\\s*(\\\\.{1,3}|…))?(?:\\\\s*(' + EXPLORED_STATUS_SUFFIX + '))?$', 'i');
    const TOOL_GROUP_HEADER_RE = new RegExp('^(.+?)(?:\\\\s*(' + EXPLORED_STATUS_SUFFIX + '))?$', 'i');
    const ACTIVITY_THINKING_CANDIDATE_RE = /^(?:Thought\\b|Thinking\\b|Explored\\b|Exploring\\b|Ran\\b|Running\\b|Run$|Edited\\b|Editing\\b|Done$|Analyzed$|Analyzing$|Created(?:\\s+outline)?$|Creating$|Deleted$|Deleting$|Searched$|Searching\\b|Read\\b|Reading\\b|Listed$|Listing\\b|Viewed$|Rejected(?:\\s+sending\\b|$)|Canceled(?:\\s+(?:edit|creation|deletion)\\b|$)|Interrupted$|Errored$|Hook\\s|Waiting\\s+for\\s+command\\s|Sent\\s|Sending\\s|Suggested\\s+sending\\s|Error\\s+sending\\s|Show\\s+\\d+\\s+more$|[·•]?\\s*Exited\\s+with\\s+code\\b|\\d+(?:[hms](?:\\s|$)|\\/\\d+\\s+steps\\b|\\s+(?:chunks?|lines?\\s+above\\s+hidden)$))|Exited\\s+with\\s+code\\b|\\s+finished$/i;
    const HOOK_EVENT_LABEL_MAP = {
        "sessionstart": "会话启动",
        "sessionend": "会话结束",
        "preinvocation": "推理前",
        "postinvocation": "推理后",
        "pretooluse": "工具调用前",
        "posttooluse": "工具调用后",
        "stop": "结束前"
    };
    const ACTIVITY_SEND_ACTION_MAP = {
        "sent": "已向命令发送",
        "sending": "正在向命令发送",
        "rejected sending": "已拒绝向命令发送",
        "suggested sending": "建议向命令发送",
        "error sending": "向命令发送失败: "
    };

    function getActivityAndThinkingUiTranslation(node, valNorm) {
        if (!valNorm || valNorm.length > 200 || !ACTIVITY_THINKING_CANDIDATE_RE.test(valNorm)) return null;
        const parentEl = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (parentEl && parentEl.hasAttribute && (parentEl.hasAttribute('data-slot-out') || parentEl.getAttribute('aria-hidden') === 'true')) {
            return null;
        }

        const ctx = isInToolActivityContext(node);
        const notContentBody = !isContentBodyContainer(node);

        // Rule A: Thinking collapsible headers (preserve Thought body sibling isolation)
        if (notContentBody || ctx.inThinkingTrigger) {
            let m = valNorm.match(THOUGHT_FOR_RE);
            if (m) {
                markThoughtContentSibling(node);
                return "思考了 " + formatActivityDuration(m[1]) + (m[2] ? " " + m[2] : "");
            }
            m = valNorm.match(THINKING_FOR_RE);
            if (m) {
                markThoughtContentSibling(node);
                return "已思考 " + formatActivityDuration(m[1]) + (m[2] ? "…" : "") + (m[3] ? " " + m[3] : "");
            }
            if (/^Thought\\s+Process$/i.test(valNorm)) {
                markThoughtContentSibling(node);
                return "思考过程";
            }
            m = valNorm.match(/^Thinking((?:\\s*\\.){1,3}|\\s*…)?$/i);
            if (m && (ctx.inThinkingTrigger || ctx.inToolGroup || ctx.inToolStep || notContentBody)) {
                markThoughtContentSibling(node);
                return m[1] ? "思考中..." : "思考中";
            }
        }

        // Rule B: Tool group elapsed duration
        if (ctx.inElapsed) {
            const em = valNorm.match(/^(?:(\\d+)h\\s*)?(?:(\\d+)m\\s*)?(\\d+)s$/i);
            if (em) {
                const parts = [];
                if (em[1]) parts.push(em[1] + " 小时");
                if (em[2]) parts.push(em[2] + " 分");
                if (em[3]) parts.push(em[3] + " 秒");
                return parts.join(" ");
            }
        }

        // Rule C: Step plan chip
        if (ctx.inStepPlan) {
            const pm = valNorm.match(/^(\\d+\\/\\d+)\\s+steps(?:\\s*[·•]\\s*(\\d+)\\s+failed)?(?:\\s*[·•]\\s*(\\d+)\\s+skipped)?$/i);
            if (pm) {
                let res = pm[1] + " 个步骤";
                if (pm[2]) res += " · " + pm[2] + " 个失败";
                if (pm[3]) res += " · " + pm[3] + " 个已跳过";
                return res;
            }
        }

        // Rule D: Tool group collapsible summary headers
        if (notContentBody && (ctx.inToolGroup || ctx.inToolStep || isCollapsibleActivityHeader(valNorm))) {
            const headerMatch = valNorm.match(TOOL_GROUP_HEADER_RE);
            if (headerMatch) {
                const body = headerMatch[1].trim().replace(/,\\s*$/, '');
                const arrow = headerMatch[2] || '';
                const clauses = body.split(/\\s*,\\s*/);
                if (clauses.length > 0) {
                    const translatedClauses = [];
                    let allMatched = true;
                    for (const cl of clauses) {
                        const tc = translateActivityHeaderClause(cl);
                        if (!tc) {
                            allMatched = false;
                            break;
                        }
                        translatedClauses.push(tc);
                    }
                    if (allMatched && translatedClauses.length > 0) {
                        return translatedClauses.join("，") + (arrow ? " " + arrow : "");
                    }
                }
            }
        }

        // Rule E & F: Live tool activity titles & individual step prefixes
        if (ctx.inToolGroup || ctx.inToolStep) {
            if (ctx.inToolGroup && /^Done$/i.test(valNorm)) {
                return "已完成";
            }
            if (Object.prototype.hasOwnProperty.call(TOOL_STEP_PREFIX_MAP, valNorm)) {
                return TOOL_STEP_PREFIX_MAP[valNorm];
            }

            let m = valNorm.match(/^Hook\\s+Json\\s+(SessionStart|SessionEnd|PreInvocation|PostInvocation|PreToolUse|PostToolUse|Stop)$/i);
            if (m) {
                const evLabel = HOOK_EVENT_LABEL_MAP[m[1].toLowerCase()] || m[1];
                return "执行钩子 · " + evLabel;
            }
            m = valNorm.match(/^Hook\\s+(.+?)\\s+(SessionStart|SessionEnd|PreInvocation|PostInvocation|PreToolUse|PostToolUse|Stop)$/i);
            if (m) {
                const evLabel = HOOK_EVENT_LABEL_MAP[m[2].toLowerCase()] || m[2];
                return "钩子 (" + m[1] + ") · " + evLabel;
            }

            m = valNorm.match(/^Running\\s+command$/i);
            if (m) return "正在执行命令";

            m = valNorm.match(/^Reading\\s+(.+)$/);
            if (m) return "正在读取 " + m[1];

            m = valNorm.match(/^Editing\\s+(.+)$/);
            if (m) return "正在编辑 " + m[1];

            m = valNorm.match(/^Listing\\s+(.+)$/);
            if (m) return "正在列出 " + m[1];

            m = valNorm.match(/^Searching\\s+(.+)$/);
            if (m) return "正在搜索 " + m[1];

            m = valNorm.match(/^Running\\s+(.+)$/);
            if (m) return "正在执行 " + m[1];

            m = valNorm.match(/^Ran\\s+(.+?)(?:\\s*[·•]\\s*Exited\\s+with\\s+code\\s+(-?\\d+))?$/);
            if (m) {
                return "已执行 " + m[1] + (m[2] !== undefined ? " · 退出码 " + m[2] : "");
            }

            m = valNorm.match(/^(.+?)\\s*[·•]\\s*Exited\\s+with\\s+code\\s+(-?\\d+)$/i);
            if (m) {
                return m[1] + " · 退出码 " + m[2];
            }

            m = valNorm.match(/^([·•]\\s*)?Exited\\s+with\\s+code\\s+(-?\\d+)\\.?$/i);
            if (m) {
                return (m[1] ? "· " : "") + "退出码 " + m[2];
            }

            if (valNorm.length <= 120) {
                m = valNorm.match(/^(.+?)\\s+finished$/i);
                if (m) return m[1] + " 已完成";
            }

            m = valNorm.match(/^Waiting\\s+for\\s+command\\s+completion\\s*\\(up\\s+to\\s+(\\d+)\\s+seconds?\\)$/i);
            if (m) return "正在等待命令完成 (最多 " + m[1] + " 秒)";

            m = valNorm.match(/^(Sent|Sending|Rejected sending|Suggested sending|Error sending)\\s+(input|termination request)\\s+to\\s+command$/i);
            if (m) {
                const target = /^input$/i.test(m[2]) ? "输入" : "终止请求";
                return (ACTIVITY_SEND_ACTION_MAP[m[1].toLowerCase()] || m[1]) + target;
            }

            m = valNorm.match(/^(\\d+)\\s+chunks?$/i);
            if (m) return m[1] + " 个片段";

            m = valNorm.match(/^(\\d+)\\s+lines?\\s+above\\s+hidden$/i);
            if (m) return "上方已隐藏 " + m[1] + " 行";

            m = valNorm.match(/^Show\\s+(\\d+)\\s+more$/i);
            if (m) return "展开另外 " + m[1] + " 项";
        }

        return null;
    }

    function translateAutomationScheduleBuilderContainer(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const rawText = getBoundedTextContent(element, 16, 200);
        if (!rawText || !/(?:Repeat every|每隔)/i.test(rawText)) return false;
        if (!/(?:hour|day|week|month|小时|天|周|月)/i.test(rawText)) return false;

        const textNodes = collectTextNodes(element);
        if (textNodes.length === 0) return false;
        let changed = false;
        for (const tn of textNodes) {
            const val = norm(tn.nodeValue);
            if (!val) continue;
            if (/^on\\s+the$/i.test(val)) {
                changed = replaceTextNode(tn, "在") || changed;
            } else if (/^at$/i.test(val)) {
                changed = replaceTextNode(tn, "的") || changed;
            } else if (/^on$/i.test(val)) {
                changed = replaceTextNode(tn, "星期") || changed;
            } else {
                const ordinalMatch = val.match(/^([1-9]|[12]\\d|3[01])(?:st|nd|rd|th)$/i);
                if (ordinalMatch) {
                    changed = replaceTextNode(tn, ordinalMatch[1] + "日") || changed;
                }
            }
        }
        return changed;
    }

    function translateEmptyStateStatus(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const text = norm(element.textContent);
        if (/^No\\s+automations\\s+yet$/i.test(text)) {
            const textNodes = collectTextNodes(element);
            if (textNodes.length > 0) {
                replaceTextNode(textNodes[0], "暂无自动化任务");
                for (let i = 1; i < textNodes.length; i++) {
                    replaceTextNode(textNodes[i], '');
                }
                return true;
            }
        }
        if (/^No\\s+runs\\s+yet$/i.test(text)) {
            const textNodes = collectTextNodes(element);
            if (textNodes.length > 0) {
                replaceTextNode(textNodes[0], "暂无运行记录");
                for (let i = 1; i < textNodes.length; i++) {
                    replaceTextNode(textNodes[i], '');
                }
                return true;
            }
        }
        return false;
    }

    function translateSearchAndArchivedGuideNotice(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || isInBlockedZone(element)) return false;
        const rawText = element.textContent || '';
        if (rawText.length > 260) return false;
        if (!/(?:Search conversations with|in the top left|View archived in the sidebar|使用左上角的|中查看已归档会话)/i.test(rawText)) return false;

        const childNodes = Array.from(element.childNodes || []);
        const setRangeText = (nodes, startIdx, endIdx, targetText) => {
            let changed = false;
            let assigned = false;
            for (let i = startIdx; i < endIdx; i++) {
                const node = nodes[i];
                if (node.nodeType !== Node.TEXT_NODE) continue;
                const val = assigned ? "" : targetText;
                assigned = true;
                changed = replaceTextNode(node, val) || changed;
            }
            return changed;
        };

        const directElementChildren = Array.from(element.children || []);
        const nonBrChildren = directElementChildren.filter(child => child.tagName?.toUpperCase() !== 'BR');
        if (nonBrChildren.length === 2 &&
            nonBrChildren[0].tagName?.toUpperCase() === 'SVG' &&
            nonBrChildren[1].tagName?.toUpperCase() === 'SVG' &&
            /(?:Search conversations with|使用左上角的)/i.test(rawText) &&
            /(?:View archived in the sidebar|中查看已归档会话)/i.test(rawText)) {
            const svg0Idx = childNodes.indexOf(nonBrChildren[0]);
            const svg1Idx = childNodes.indexOf(nonBrChildren[1]);
            if (svg0Idx < 0 || svg1Idx <= svg0Idx) return false;
            let changed = false;
            changed = setRangeText(childNodes, 0, svg0Idx, "使用左上角的 ") || changed;
            const brIdx = childNodes.findIndex((node, idx) => idx > svg0Idx && idx < svg1Idx && node.nodeType === Node.ELEMENT_NODE && node.tagName?.toUpperCase() === 'BR');
            if (brIdx > svg0Idx) {
                changed = setRangeText(childNodes, svg0Idx + 1, brIdx, " 搜索会话") || changed;
                changed = setRangeText(childNodes, brIdx + 1, svg1Idx, "在侧边栏(") || changed;
            } else {
                changed = setRangeText(childNodes, svg0Idx + 1, svg1Idx, " 搜索会话. 在侧边栏(") || changed;
            }
            changed = setRangeText(childNodes, svg1Idx + 1, childNodes.length, " 菜单)中查看已归档会话") || changed;
            return changed;
        }

        if (directElementChildren.length === 1 &&
            directElementChildren[0].tagName?.toUpperCase() === 'SVG' &&
            /(?:Search conversations with|in the top left|使用左上角的)/i.test(rawText) &&
            !/(?:View archived|已归档会话)/i.test(rawText)) {
            const svgIdx = childNodes.indexOf(directElementChildren[0]);
            if (svgIdx < 0) return false;
            let changed = false;
            changed = setRangeText(childNodes, 0, svgIdx, "使用左上角的 ") || changed;
            changed = setRangeText(childNodes, svgIdx + 1, childNodes.length, " 搜索会话") || changed;
            return changed;
        }

        if (directElementChildren.length === 1 &&
            directElementChildren[0].tagName?.toUpperCase() === 'SVG' &&
            /(?:View archived in the sidebar|中查看已归档会话)/i.test(rawText) &&
            !/(?:Search conversations with|in the top left|使用左上角的)/i.test(rawText)) {
            const svgIdx = childNodes.indexOf(directElementChildren[0]);
            if (svgIdx < 0) return false;
            let changed = false;
            changed = setRangeText(childNodes, 0, svgIdx, "在侧边栏（") || changed;
            changed = setRangeText(childNodes, svgIdx + 1, childNodes.length, " 菜单）中查看已归档会话") || changed;
            return changed;
        }

        if (directElementChildren.length === 1 &&
            directElementChildren[0].tagName?.toUpperCase() === 'SPAN' &&
            /(?:View archived in the sidebar|中查看已归档会话)/i.test(rawText)) {
            const innerSpan = directElementChildren[0];
            const innerChildren = Array.from(innerSpan.children || []);
            if (innerChildren.length !== 1 || innerChildren[0].tagName?.toUpperCase() !== 'SVG') return false;
            const spanIdx = childNodes.indexOf(innerSpan);
            const innerNodes = Array.from(innerSpan.childNodes || []);
            const svgIdx = innerNodes.indexOf(innerChildren[0]);
            if (spanIdx < 0 || svgIdx < 0) return false;
            let changed = false;
            changed = setRangeText(childNodes, 0, spanIdx, "在侧边栏") || changed;
            changed = setRangeText(innerNodes, 0, svgIdx, "（") || changed;
            changed = setRangeText(innerNodes, svgIdx + 1, innerNodes.length, " 菜单）") || changed;
            changed = setRangeText(childNodes, spanIdx + 1, childNodes.length, "中查看已归档会话") || changed;
            return changed;
        }

        return false;
    }

    const SKILL_PICKER_CONTAINER_REGEX = /(?:quick question without interrupting|align on a plan|team of agents to autonomously|recent successes or corrections|Boost multi-agent orchestrator|Antigravity Customization System|comprehensive guide, quick reference, and sitemap|render rich interactive HTML widgets|scheduled background automation|manage and create plugins|namespaced bundles of skills|MCP servers, skills, slash commands|other coding agents|Build, package, and debug MCP Apps|manage Google Docs|draft, and edit docs|and write your Google Docs|schedule events, and RSVP|draft, and send emails in Gmail|Run your Gmail inbox|manage Gmail messages, drafts, labels|format spreadsheets|edit, and export presentations|upload, download, and share files|Preview & Quota Heavy\\) Run a swarm|several agents working in parallel|native-swarm worker whose brief says it is the monitor|不中断主会话|通过访谈与我对齐|智能体团队自主应对|反思最近的成功或改进|Boost 多智能体编排器|个性化定制系统的综合指南|全面指南、快速参考和网站地图|交互式 HTML 小组件|定时后台自动化|计划后台自动化|管理和创建插件|迁移到一个新的 Antigravity 插件中|构建、打包和调试 MCP 应用|管理 Google 文档|起草和编辑文档|安排活动并回复邀请|在 Gmail 中搜索、阅读、起草并发送电子邮件|管理您的 Gmail 收件箱|管理 Gmail 邮件、草稿、标签|编写和格式化电子表格|导出演示文稿|上传、下载和共享文件|运行蜂群协作|指定为监控员的原生蜂群)/i;

    function translateSwarmBoardEmptyBody(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        const tag = element.tagName?.toUpperCase();
        const isEmptyBody = element.getAttribute?.('data-testid') === 'swarm-empty-body' || element.id === 'empty-body';
        if (tag !== 'P' && !isEmptyBody) return false;
        const rawText = getBoundedTextContent(element, 12, 320);
        if (!rawText) return false;
        const normalized = norm(rawText);
        let prefixTarget = null;
        if (/^Swarms\\s+started\\s+in\\s+this\\s+conversation\\s+appear\\s+here\\s+automatically,\\s+with\\s+their\\s+board,\\s+members\\s+and\\s+@mention\\s+graph\\.\\s+Start\\s+one\\s+with\\s+\\/swarm[.。]?$/i.test(normalized) ||
            /^在此会话中启动的蜂群协作会自动显示在这里/.test(normalized)) {
            prefixTarget = "在此会话中启动的蜂群协作会自动显示在这里，并展示其消息板、成员和 @提及 图谱. 请使用 ";
        } else if (/^Open\\s+this\\s+pane\\s+from\\s+a\\s+conversation\\s+to\\s+see\\s+its\\s+swarm\\.\\s+Swarms\\s+started\\s+there\\s+appear\\s+here\\s+automatically;\\s+start\\s+one\\s+with\\s+\\/swarm[.。]?$/i.test(normalized) ||
            /^请从会话中打开此窗格以查看其蜂群协作/.test(normalized)) {
            prefixTarget = "请从会话中打开此窗格以查看其蜂群协作. 在该会话中启动的蜂群会自动显示在这里; 请使用 ";
        }
        if (!prefixTarget) return false;

        const directChildren = Array.from(element.children || []);
        if (directChildren.length !== 1 || directChildren[0].tagName?.toUpperCase() !== 'CODE') return false;
        const codeEl = directChildren[0];
        if (norm(codeEl.textContent) !== '/swarm') return false;

        const childNodes = Array.from(element.childNodes || []);
        const codeIdx = childNodes.indexOf(codeEl);
        if (codeIdx < 0) return false;

        const setRangeText = (nodes, startIdx, endIdx, targetText) => {
            let changed = false;
            let assigned = false;
            for (let i = startIdx; i < endIdx; i++) {
                const n = nodes[i];
                if (n.nodeType !== Node.TEXT_NODE) continue;
                const val = assigned ? "" : targetText;
                assigned = true;
                changed = replaceTextNode(n, val) || changed;
            }
            return changed;
        };

        setRangeText(childNodes, 0, codeIdx, prefixTarget);
        setRangeText(childNodes, codeIdx + 1, childNodes.length, " 启动.");
        return 'skip_children';
    }

    const IS_PLUGIN_PROTOCOL = (() => {
        try {
            return globalThis.location?.protocol === 'plugin:';
        } catch (e) {
            return false;
        }
    })();
    let swarmBoardDocCached = IS_PLUGIN_PROTOCOL ? null : false;
    let swarmBoardDocEpoch = -1;

    function isSwarmBoardDocument() {
        if (!IS_PLUGIN_PROTOCOL) return false;
        if (swarmBoardDocCached === true) return true;
        if (swarmBoardDocCached === false && swarmBoardDocEpoch === domMutationEpoch) return false;
        try {
            const matched = Boolean(
                document.getElementById('board')?.getAttribute('data-testid') === 'swarm-board' ||
                document.getElementById('empty')?.getAttribute('data-testid') === 'swarm-empty-state' ||
                document.getElementById('loading')?.getAttribute('data-testid') === 'swarm-loading' ||
                (document.getElementById('tabbtn-feed') && document.getElementById('f-agent'))
            );
            swarmBoardDocCached = matched;
            swarmBoardDocEpoch = domMutationEpoch;
            return matched;
        } catch (e) {
            return false;
        }
    }

    function formatSwarmDuration(raw) {
        if (!raw) return raw;
        return String(raw)
            .replace(/(\\d+)\\s*d\\b/g, '$1 天')
            .replace(/(\\d+)\\s*h\\b/g, '$1 小时')
            .replace(/(\\d+)\\s*m\\b/g, '$1 分钟')
            .replace(/(\\d+)\\s*s\\b/g, '$1 秒')
            .replace(/\\s+/g, ' ')
            .trim();
    }

    function translateSwarmBoardOverviewNotice(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        if (element.id !== 'ov-notice' && element.getAttribute?.('data-testid') !== 'swarm-overview-notice') return false;
        const rawText = getBoundedTextContent(element, 12, 320);
        if (!rawText) return false;
        const normalized = norm(rawText);
        if (!/^The\\s+narrator\\s+\\([^)]+\\)\\s+was\\s+stopped\\.\\s+Ask\\s+the\\s+coordinator\\s+to\\s+add\\s+a\\s+new\\s+one\\s+\\([^)]+\\)\\.?$/i.test(normalized)) {
            return false;
        }
        const directChildren = Array.from(element.children || []);
        if (directChildren.length !== 2 ||
            directChildren[0].tagName?.toUpperCase() !== 'B' ||
            directChildren[1].tagName?.toUpperCase() !== 'CODE') {
            return false;
        }
        const childNodes = Array.from(element.childNodes || []);
        const bIdx = childNodes.indexOf(directChildren[0]);
        const codeIdx = childNodes.indexOf(directChildren[1]);
        if (bIdx < 0 || codeIdx <= bIdx) return false;

        const setRangeText = (nodes, startIdx, endIdx, targetText) => {
            let changed = false;
            let assigned = false;
            for (let i = startIdx; i < endIdx; i++) {
                const n = nodes[i];
                if (n.nodeType !== Node.TEXT_NODE) continue;
                const val = assigned ? "" : targetText;
                assigned = true;
                changed = replaceTextNode(n, val) || changed;
            }
            return changed;
        };

        setRangeText(childNodes, 0, bIdx, "叙事者 (");
        setRangeText(childNodes, bIdx + 1, codeIdx, ") 已停止. 请让协调者添加新叙事者 (");
        setRangeText(childNodes, codeIdx + 1, childNodes.length, ").");
        return 'skip_children';
    }

    function translateSwarmBoardContainers(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        const emptyRes = translateSwarmBoardEmptyBody(element);
        if (emptyRes) return emptyRes;
        const noticeRes = translateSwarmBoardOverviewNotice(element);
        if (noticeRes) return noticeRes;
        return false;
    }

    function translateSwarmOverviewReason(reason) {
        if (!reason) return reason;
        const r = norm(reason);
        if (/^view\\.html\\s+is\\s+over\\s+64\\s+KB$/i.test(r)) return "view.html 超过 64 KB";
        if (/^no\\s+view\\.html\\s+yet$/i.test(r)) return "尚无 view.html";
        if (/^loading\\s+the\\s+narrator\\s+view$/i.test(r)) return "正在加载叙事者视图";
        const failMatch = r.match(/^the\\s+narrator['’]s\\s+view\\s+failed\\s+\\((.+)\\)$/i);
        if (failMatch) return "叙事者视图加载失败 (" + failMatch[1] + ")";
        return reason;
    }

    function getSwarmBoardUiTranslation(nodeOrEl, valNorm, originalVal, isAttr, attrName = '') {
        if (!valNorm) return null;
        if (isAttr) {
            const el = nodeOrEl;
            if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
            const elId = el.id || '';
            if (elId === 'swarm-title') return null;

            if (attrName === 'placeholder' || attrName === 'aria-placeholder' || attrName === 'data-placeholder') {
                if (elId === 'f-search' && valNorm === 'Search') return "搜索";
                if (el.classList?.contains('o2-msin') && valNorm === 'Search members') return "搜索成员";
                return null;
            }

            if (elId === 'f-search' && valNorm === 'Search posts') return "搜索消息";
            if (el.classList?.contains('o2-msin') && valNorm === 'Search members') return "搜索成员";
            if (elId === 'live') {
                if (valNorm === 'Updates automatically') return "自动更新";
                if (valNorm === 'Lost contact with the swarm sidecar; retrying') return "与蜂群 Sidecar 失去连接; 正在重试";
                return null;
            }
            if (el.classList?.contains('tabs') && attrName === 'aria-label' && valNorm === 'Swarm views') return "蜂群视图";
            if (elId === 'f-toggle') {
                if (valNorm === 'Filters') return "筛选";
                if (valNorm === 'Filters (active)') return "筛选 (已启用)";
                return null;
            }
            if (elId === 'channel-tabs' && attrName === 'aria-label' && valNorm === 'Channels') return "频道";
            if (el.classList?.contains('channel-tab') && attrName === 'title') {
                if (valNorm === 'Posts in every channel') return "所有频道中的消息";
                if (valNorm === 'main: the whole swarm reads it') return "main: 整个蜂群都会读取的频道";
                if (/\\n(?:created by |archived$)/i.test(originalVal)) {
                    const nextTip = originalVal
                        .replace(/\\ncreated by ([^\\n]+)/i, "\\n创建者: $1")
                        .replace(/\\narchived$/i, "\\n已归档");
                    return nextTip !== originalVal ? nextTip : null;
                }
                return null;
            }
            if (elId === 'f-agent') {
                if (valNorm === 'Filter by poster') return "按发送者筛选";
                if (valNorm === 'Show posts by one member') return "仅显示某位成员发送的消息";
                return null;
            }
            if (elId === 'f-mention') {
                if (valNorm === 'Filter by recipient') return "按提及对象筛选";
                if (valNorm === 'Show posts that call on one member') return "仅显示提及某位成员的消息";
                return null;
            }
            if (elId === 'f-channel') {
                if (valNorm === 'Filter by channel') return "按频道筛选";
                if (valNorm === 'Show posts in one channel') return "仅显示某个频道中的消息";
                return null;
            }
            if (el.classList?.contains('switch') && attrName === 'title') {
                if (valNorm === 'Keep the newest post in view') return "保持最新消息在视图中";
                if (valNorm === 'Hide killed and inactive members from the graph') return "在关系图中隐藏已终止和非活跃成员";
                if (valNorm === 'Draw @all as an edge to every member') return "将 @all 绘制为指向每位成员的连线";
                return null;
            }
            if (elId === 'agents' && attrName === 'aria-label' && valNorm === "Show or hide each member's posts") {
                return "显示或隐藏每位成员的消息";
            }
            if (el.classList?.contains('chip') && attrName === 'title') {
                const lines = String(originalVal || '').split('\\n');
                if (lines.length === 2 && /^(?:Hidden from the board; click to show|Click to hide from the board)$/i.test(lines[1].trim())) {
                    const m1 = lines[0].match(/^(.+?)(\\s+\\(you\\))?\\s+·\\s+([^·]+?)(?:\\s+·\\s+([^·]+?))?\\s+·\\s+(Active|Waiting|Killed)\\s+·\\s+(\\d+)\\s+posts?$/i);
                    if (m1) {
                        const roleMap = { coordinator: "协调者", worker: "工作节点", narrator: "叙事者", monitor: "监控员" };
                        const statusMap = { active: "活跃", waiting: "等待中", killed: "已终止" };
                        const roleVal = roleMap[m1[3].trim().toLowerCase()] || m1[3].trim();
                        const statusVal = statusMap[m1[5].toLowerCase()] || m1[5];
                        const line2 = /^Hidden/i.test(lines[1].trim()) ? "已从消息板隐藏; 点击显示" : "点击从消息板隐藏";
                        return m1[1] + (m1[2] ? " (你)" : "") + " · " + roleVal + (m1[4] ? " · " + m1[4] : "") + " · " + statusVal + " · " + m1[6] + " 条消息\\n" + line2;
                    }
                }
                return null;
            }
            if (el.classList?.contains('msg-channel') && attrName === 'title') {
                const chMatch = valNorm.match(/^Posted\\s+in\\s+(#\\S+);\\s+click\\s+to\\s+show\\s+only\\s+(#\\S+)$/i);
                if (chMatch) return "发布于 " + chMatch[1] + "; 点击仅显示 " + chMatch[2];
                return null;
            }
            if (el.classList?.contains('msg-author') && attrName === 'title' && valNorm === 'Not on the roster') {
                return "不在成员名单中";
            }
            if (el.classList?.contains('btn-group') && attrName === 'aria-label' && valNorm === 'Replay') return "回放";
            if (el.classList?.contains('segmented') && attrName === 'aria-label' && valNorm === 'File') return "文件";
            if (elId === 'replay-start' && valNorm === 'Jump to start') return "跳至开头";
            if (elId === 'replay-back') {
                if (valNorm === 'Previous post (←)') return "上一条消息 (←)";
                if (valNorm === 'Previous post') return "上一条消息";
                return null;
            }
            if (elId === 'replay-play') {
                if (valNorm === 'Play / pause replay (space)') return "播放 / 暂停回放 (空格)";
                if (valNorm === 'Play replay') return "播放回放";
                if (valNorm === 'Pause replay') return "暂停回放";
                return null;
            }
            if (elId === 'replay-fwd') {
                if (valNorm === 'Next post (→)') return "下一条消息 (→)";
                if (valNorm === 'Next post') return "下一条消息";
                return null;
            }
            if (elId === 'replay-slider') {
                if (valNorm === 'Replay position') return "回放进度";
                if (valNorm === 'Scrub through board posts') return "拖动查看消息板历史";
                return null;
            }
            if (elId === 'replay-live' && valNorm === 'Show everything and follow live') return "显示全部并实时跟随";
            if (elId === 'replay-timing' && valNorm === 'Replay pacing') return "回放节奏";
            if (elId === 'replay-speed' && valNorm === 'Replay speed') return "回放速度";
            if (elId === 'graph' && attrName === 'aria-label' && valNorm === 'Who @mentions whom') return "成员 @提及 关系图";
            if (elId === 'raw-copy' && valNorm === 'Copy to clipboard') return "复制到剪贴板";
            if (elId === 'ov-system' && attrName === 'aria-label' && valNorm === 'System alerts') return "系统提醒";
            if (el.getAttribute?.('data-testid') === 'swarm-overview-badge' && attrName === 'title') {
                if (valNorm === 'The narrator is updating the overview') return "叙事者正在更新概览";
                if (valNorm === 'The narrator is waiting for new board posts') return "叙事者正在等待消息板的新消息";
                if (valNorm === 'The narrator was killed; the overview no longer updates') return "叙事者已停止; 概览将不再更新";
                const failTip = valNorm.match(/^The\\s+narrator['’]s\\s+last\\s+step\\s+failed:\\s*(.+)$/i);
                if (failTip) return "叙事者上一步失败: " + failTip[1];
                return null;
            }
            if (el.getAttribute?.('data-testid') === 'swarm-overview-stale' && attrName === 'title') {
                const staleMatch = valNorm.match(/^(\\d+)\\s+posts?\\s+since\\s+the\\s+view\\s+was\\s+updated$/i);
                if (staleMatch) return "自上次视图更新以来已有 " + staleMatch[1] + " 条新消息";
                return null;
            }
            if (el.getAttribute?.('data-testid') === 'swarm-overview-freshness' && attrName === 'title') {
                const freshTip = valNorm.match(/^Narrator\\s+read\\s+up\\s+to\\s+(#\\d+)\\s+of\\s+(\\d+)$/i);
                if (freshTip) return "叙事者已读至 " + freshTip[1] + " / " + freshTip[2];
                return null;
            }
            if (el.classList?.contains('ov-iframe') && attrName === 'title' && valNorm === 'Narrator view (AI-generated)') {
                return "叙事者视图 (AI 生成)";
            }
            if (el.classList?.contains('o2-rexp') && valNorm === 'Open full timeline') return "打开完整时间线";
            if (el.classList?.contains('o2-rswipe') && valNorm === 'Compare then and now') return "对比当时与当前";
            if (el.classList?.contains('o2-rscrub') && valNorm === 'Scrub through progress') return "拖动查看进度";
            if (el.classList?.contains('o2-tprog') && attrName === 'title') {
                const pTip = valNorm.match(/^(.+?)\\s+done$/i);
                if (pTip) return pTip[1] + " 已完成";
                return null;
            }
            if (el.classList?.contains('o2-crew') && attrName === 'aria-label' && valNorm === 'Filter by worker') return "按成员筛选";
            if (el.classList?.contains('o2-m') && el.classList?.contains('all') && attrName === 'title' && valNorm === 'All workers') return "全部成员";
            if (el.getAttribute?.('data-testid') === 'swarm-member-owner' && attrName === 'title') {
                const runMatch = valNorm.match(/^Runs\\s+on\\s+(.+)$/i);
                if (runMatch) return "运行于 " + runMatch[1];
                return null;
            }
            if (el.classList?.contains('o2-tv') && attrName === 'aria-label' && valNorm === 'Progress') return "进度";
            if (el.classList?.contains('o2-tvx') && attrName === 'aria-label' && valNorm === 'Close') return "关闭";
            if (el.classList?.contains('o2-tvnav') && attrName === 'aria-label') {
                if (valNorm === 'Previous') return "上一帧";
                if (valNorm === 'Next') return "下一帧";
                return null;
            }
            if (el.classList?.contains('o2-tvstrip') && attrName === 'aria-label' && valNorm === 'Frames') return "帧列表";
            return null;
        }

        const textNode = nodeOrEl;
        const parent = textNode ? textNode.parentElement : null;
        if (!parent) return null;
        const pTag = parent.tagName ? parent.tagName.toUpperCase() : '';
        const pcl = parent.classList;
        const pid = parent.id || '';
        const pRole = parent.getAttribute?.('role') || '';
        const pTestId = parent.getAttribute?.('data-testid') || '';

        if (pcl?.contains('o2-thn') || pcl?.contains('o2-who')) return null;

        if (pid === 'swarm-title') {
            return valNorm === 'Untitled swarm' ? "未命名蜂群" : null;
        }
        if (pcl?.contains('loading-caption') || pid === 'empty-title' || pcl?.contains('empty-hint')) {
            if (/^Looking\\s+for\\s+this\\s+conversation['’]s\\s+swarm(?:…|\\.\\.\\.)$/i.test(valNorm)) return "正在查找当前会话的蜂群协作...";
            if (valNorm === 'No swarm in this conversation') return "当前会话中暂无蜂群协作";
            if (valNorm === 'Watching for a swarm') return "正在监听蜂群动态";
            return null;
        }
        if (pid === 'live-label' || pid === 'replay-live') {
            if (valNorm === 'Live') return "实时";
            if (valNorm === 'Reconnecting') return "重连中";
            return null;
        }
        if (pRole === 'tab' && pcl?.contains('tab')) {
            if (valNorm === 'Overview') return "概览";
            if (valNorm === 'Board') return "消息板";
            if (valNorm === 'Members') return "成员";
            if (valNorm === 'Graph') return "关系图";
            if (valNorm === 'Raw') return "原始数据";
            return null;
        }
        if (pcl?.contains('channel-tab') && valNorm === 'All') {
            return "全部";
        }
        if (pTag === 'OPTION') {
            const selectId = parent.parentElement?.id || '';
            if (selectId === 'f-agent') {
                if (valNorm === 'From anyone') return "来自任何人";
                const fromMatch = valNorm.match(/^From\\s+(.+)$/i);
                if (fromMatch) return "来自 " + fromMatch[1];
                return null;
            }
            if (selectId === 'f-mention') {
                if (valNorm === 'To anyone') return "提及任何人";
                if (valNorm === 'To no one') return "未提及任何人";
                if (valNorm === 'To @all') return "提及 @all";
                const toMatch = valNorm.match(/^To\\s+(.+)$/i);
                if (toMatch) return "提及 " + toMatch[1];
                return null;
            }
            if (selectId === 'f-channel') {
                if (valNorm === 'All channels') return "全部频道";
                const arcMatch = valNorm.match(/^(#.+?)\\s+\\(archived\\)$/i);
                if (arcMatch) return arcMatch[1] + " (已归档)";
                return null;
            }
            if (selectId === 'replay-timing') {
                if (valNorm === 'Even pacing') return "匀速节奏";
                if (valNorm === 'Real-time gaps') return "真实时间间隔";
                return null;
            }
            return null;
        }
        if (parent.closest?.('label.switch')) {
            if (valNorm === 'Follow') return "跟随";
            if (valNorm === 'Hide inactive') return "隐藏非活跃";
            if (valNorm === 'Expand @all') return "展开 @all";
            return null;
        }
        if (pcl?.contains('chip-name') && parent.closest?.('#agents')) {
            const youMatch = valNorm.match(/^(.+)\\s+\\(you\\)$/i);
            if (youMatch) return youMatch[1] + " (你)";
            return null;
        }
        if (pid === 'jump-latest' && valNorm === 'Latest') return "最新消息";
        if (pcl?.contains('divider') && pTestId === 'swarm-unread-divider' && valNorm === 'New') return "新消息";
        if (pcl?.contains('msg-more')) {
            if (valNorm === 'Show more') return "显示更多";
            if (valNorm === 'Show less') return "显示更少";
            return null;
        }
        if (pcl?.contains('msg-note') && valNorm === 'not on roster') return "不在成员名单中";
        if (parent.closest?.('.feed-empty')) {
            if (valNorm === 'No posts match') return "没有匹配的消息";
            if (valNorm === 'Try a different search or member filter.') return "请尝试其他搜索关键词或成员筛选条件.";
            if (valNorm === 'Clear filters') return "清除筛选";
            if (valNorm === 'No posts yet') return "暂无消息";
            if (valNorm === 'Posts to the swarm board will appear here as members talk.') return "成员在蜂群消息板中发言后，消息将显示在这里.";
            return null;
        }
        if (pcl?.contains('legend-item')) {
            if (valNorm === '@mention, width = count') return "@提及，线宽 = 次数";
            if (valNorm === 'via @all') return "通过 @all";
            if (valNorm === 'posted with no mention') return "已发言但未提及他人";
            if (valNorm === '@all posts, drawn by Expand @all') return "@all 消息，启用“展开 @all”时绘制";
            return null;
        }
        if (pTag === 'B' && parent.parentElement?.id === 'replay-label') {
            const postCountMatch = valNorm.match(/^(\\d+)\\s+posts?$/i);
            if (postCountMatch) return postCountMatch[1] + " 条消息";
            return null;
        }
        if (pid === 'replay-label') {
            const overMatch = valNorm.match(/^over\\s+(.+)$/i);
            if (overMatch) return "共耗时 " + formatSwarmDuration(overMatch[1]);
            const ofMatch = valNorm.match(/^of\\s+(\\d+)(?:\\s+·\\s+(#\\d+)\\s+at\\s+(.+?)\\s+\\(\\+([^)]+)\\))?$/i);
            if (ofMatch) {
                return "/ " + ofMatch[1] + (ofMatch[2] ? " · " + ofMatch[2] + " 于 " + ofMatch[3] + " (+" + formatSwarmDuration(ofMatch[4]) + ")" : "");
            }
            return null;
        }
        if (pid === 'raw-copy-label') {
            if (valNorm === 'Copy') return "复制";
            if (valNorm === 'Copied') return "已复制";
            if (valNorm === 'Copy failed') return "复制失败";
            return null;
        }
        if (pcl?.contains('size') && parent.parentElement?.id === 'raw-meta') {
            const sizeMatch = valNorm.match(/^·\\s*(\\d+(?:\\.\\d+)?\\s*(?:B|KB|MB))(?:\\s*·\\s*(\\d+)\\s+lines?)?$/i);
            if (sizeMatch) return "· " + sizeMatch[1] + (sizeMatch[2] ? " · " + sizeMatch[2] + " 行" : "");
            return null;
        }
        if (pTestId === 'swarm-overview-badge') {
            if (valNorm === 'updating') return "更新中";
            if (valNorm === 'watching') return "监听中";
            if (valNorm === 'stopped') return "已停止";
            if (valNorm === 'paused: quota') return "已暂停: 配额不足";
            if (valNorm === 'paused: error') return "已暂停: 出错";
            return null;
        }
        if (pTestId === 'swarm-overview-stale' && valNorm === 'stale') return "已过期";
        if (pTestId === 'swarm-overview-freshness') {
            const fMatch = valNorm.match(/^read\\s+(#\\d+)(?:\\s*·\\s*updated\\s+(.+)\\s+ago)?$/i);
            if (fMatch) {
                return "已读至 " + fMatch[1] + (fMatch[2] ? " · " + formatSwarmDuration(fMatch[2]) + "前更新" : "");
            }
            return null;
        }
        if (pTag === 'B' && parent.parentElement?.classList?.contains('ov-sys-text') && valNorm === 'system:') {
            return "系统:";
        }
        if (parent.closest?.('.ov-sys') && pTag === 'BUTTON' && valNorm === 'Open') {
            return "打开";
        }
        if (pid === 'ov-notice' || pTestId === 'swarm-overview-notice') {
            if (valNorm === 'No narrator in this swarm. Ask the coordinator to add one.') return "当前蜂群中暂无叙事者. 请让协调者添加一位.";
            if (/^The\\s+narrator['’]s\\s+view\\.json\\s+is\\s+over\\s+64\\s+KB,\\s+so\\s+it\\s+isn['’]t\\s+shown\\.?$/i.test(valNorm)) {
                return "叙事者的 view.json 超过 64 KB，因此未予显示.";
            }
            if (/^The\\s+narrator['’]s\\s+view\\.json\\s+isn['’]t\\s+valid\\s+JSON\\s+yet\\.?$/i.test(valNorm)) {
                return "叙事者的 view.json 尚不是有效的 JSON.";
            }
            if (/^The\\s+narrator\\s+hasn['’]t\\s+published\\s+an\\s+overview\\s+yet\\.?$/i.test(valNorm)) {
                return "叙事者尚未发布概览.";
            }
            if (valNorm === 'Showing the last good view.json; the current file is over 64 KB.') {
                return "正在显示上一次有效的 view.json; 当前文件超过 64 KB.";
            }
            if (valNorm === 'Showing the last good view.json; the current file is not valid JSON.') {
                return "正在显示上一次有效的 view.json; 当前文件不是有效的 JSON.";
            }
            return null;
        }
        if (pcl?.contains('ov-label-text')) {
            const ovMatch = valNorm.match(/^overview\\s*·\\s*from\\s+the\\s+narrator['’]s\\s+notes(?:\\s*·\\s*(.+))?$/i);
            if (ovMatch) {
                return "概览 · 来自叙事者笔记" + (ovMatch[1] ? " · " + translateSwarmOverviewReason(ovMatch[1]) : "");
            }
            if (/^narrator['’]s\\s+page\\s*·\\s*AI-generated$/i.test(valNorm)) return "叙事者页面 · AI 生成";
            return null;
        }
        if (pid === 'ov-mode') {
            if (/^Narrator['’]s\\s+page$/i.test(valNorm)) return "叙事者页面";
            if (/^Retry\\s+narrator['’]s\\s+page$/i.test(valNorm)) return "重试叙事者页面";
            if (valNorm === 'Overview') return "概览";
            return null;
        }
        if (pid === 'ov-open-coord' && valNorm === 'Open coordinator chat') return "打开协调者聊天";
        if (parent.closest?.('.ov-hint') && valNorm === 'Want this view different? Tell the coordinator.') {
            return "想要调整此视图? 请告知协调者.";
        }
        if (pid === 'ov-ack' && /^Last\\s+change:/i.test(valNorm)) {
            return originalVal.replace(/^(\\s*)Last\\s+change:\\s*/i, '$1上次调整: ');
        }
        if (pTestId === 'swarm-source') {
            const rmMatch = valNorm.match(/^(.+?)\\s*·\\s*(\\d+)\\s+machines?$/i);
            if (rmMatch) return (rmMatch[1] === 'Remote' ? "远程" : rmMatch[1]) + " · " + rmMatch[2] + " 台设备";
            const stMatch = valNorm.match(/^(.+?)\\s*·\\s*(reconnecting|connecting|unavailable)$/i);
            if (stMatch) {
                const stMap = { reconnecting: "重连中", connecting: "连接中", unavailable: "不可用" };
                return (stMatch[1] === 'Remote' ? "远程" : stMatch[1]) + " · " + (stMap[stMatch[2].toLowerCase()] || stMatch[2]);
            }
            return null;
        }
        if (parent.closest?.('.o2-onb')) {
            if (valNorm === 'Your swarm is starting') return "蜂群正在启动";
            if (valNorm === 'One goal') return "同一目标";
            if (valNorm === 'The coordinator splits it into tasks.') return "协调者将其拆分为多个任务.";
            if (valNorm === 'Many workers') return "多位成员";
            if (valNorm === 'Each takes a task, and they run in parallel.') return "各自领取任务并并行推进.";
            if (valNorm === 'One board') return "同一消息板";
            if (valNorm === 'Updates land here. You step in only when asked.') return "进展统一汇总于此. 仅在需要时由您介入.";
            if (valNorm === 'Waiting for the first update') return "正在等待首条进展更新";
            return null;
        }
        if (pcl?.contains('o2-glbl') && valNorm === 'Goal') return "目标";
        if (pTag === 'B' && parent.parentElement?.classList?.contains('o2-runh') && valNorm === 'Running') return "进行中";
        if (pcl?.contains('o2-h')) {
            if (valNorm === 'The team') return "团队成员";
            if (valNorm === 'Threads') return "工作线程";
            if (valNorm === 'Blocked') return "已阻塞";
            if (valNorm === 'Running') return "进行中";
            if (valNorm === 'Planned next') return "后续计划";
            return null;
        }
        if (pcl?.contains('o2-none')) {
            if (valNorm === 'Nothing blocked') return "暂无阻塞项";
            if (valNorm === 'Nothing running') return "暂无进行中任务";
            if (valNorm === 'Nothing planned') return "暂无后续计划";
            return null;
        }
        if (pcl?.contains('o2-more')) {
            const moreMatch = valNorm.match(/^\\+(\\d+)\\s+more$/i);
            if (moreMatch) return "另外 " + moreMatch[1] + " 项";
            return null;
        }
        if (pTag === 'B' && parent.parentElement?.classList?.contains('o2-progt')) {
            const bMatch = valNorm.match(/^(\\d+)\\s+of\\s+(\\d+)$/i);
            if (bMatch) return bMatch[1] + " / " + bMatch[2];
            return null;
        }
        if (pcl?.contains('o2-progt') && /^tasks\\s+done$/i.test(valNorm)) return "项任务已完成";
        if (pcl?.contains('o2-pchip')) {
            let pm = valNorm.match(/^(\\d+)\\s+needs?\\s+you$/i);
            if (pm) return pm[1] + " 项待您确认";
            pm = valNorm.match(/^(\\d+)\\s+blocked$/i);
            if (pm) return pm[1] + " 项阻塞";
            pm = valNorm.match(/^(\\d+)\\s+threads?\\s+open$/i);
            if (pm) return pm[1] + " 个线程进行中";
            pm = valNorm.match(/^(\\d+)\\s+active$/i);
            if (pm) return pm[1] + " 项活跃";
            return null;
        }
        if (pcl?.contains('o2-doneempty') && valNorm === 'No tasks completed yet.') return "暂未完成任何任务.";
        if (pcl?.contains('o2-qhdr')) {
            const qm = valNorm.match(/^Up\\s+next\\s*·\\s*(\\d+)$/i);
            if (qm) return "接下来 · " + qm[1];
            return null;
        }
        if (pcl?.contains('o2-tprog') && valNorm === 'In review') return "审核中";
        if (pTag === 'B' && parent.parentElement?.classList?.contains('o2-tht')) {
            const o2tHost = parent.closest?.('[data-o2t]');
            const o2tId = o2tHost ? (o2tHost.getAttribute('data-o2t') || '') : '';
            if (o2tId === 't-asks' || o2tId === 't-other') {
                if (valNorm === 'Needs you') return "需要您确认";
                if (valNorm === 'Tasks') return "任务";
                if (valNorm === 'Other') return "其他";
            }
            return null;
        }
        if (pTag === 'EM' && parent.parentElement?.classList?.contains('o2-tht')) {
            if (valNorm === 'Needs you') return "需要您确认";
            if (valNorm === 'Blocked') return "已阻塞";
            if (valNorm === 'Moving') return "推进中";
            if (valNorm === 'Not started') return "未开始";
            if (valNorm === 'Done') return "已完成";
            return null;
        }
        if (pTag === 'SPAN' && parent.parentElement?.classList?.contains('o2-thn') && valNorm === 'Now') return "当前";
        if (pcl?.contains('o2-btn')) {
            if (valNorm === 'Reply') return "回复";
            if (valNorm === 'Open') return "打开";
            return null;
        }
        if (pcl?.contains('o2-rmeta') || pcl?.contains('o2-tvmeta')) {
            const rMatch = valNorm.match(/^(\\d+)\\s+of\\s+(\\d+)\\s+tasks?\\s+done$/i);
            if (rMatch) return rMatch[1] + " / " + rMatch[2] + " 项任务已完成";
            return null;
        }
        if (pcl?.contains('o2-rcmp')) {
            if (valNorm === 'Compare with now') return "与当前对比";
            if (valNorm === 'Hide compare') return "隐藏对比";
            return null;
        }
        if (pcl?.contains('o2-rtag') || pcl?.contains('o2-tvpos')) {
            if (valNorm === 'Now') return "当前";
            const npMatch = valNorm.match(/^Now\\s*·\\s*(.+)$/i);
            if (npMatch) return "当前 · " + npMatch[1];
            return null;
        }
        if (pTag === 'B' && parent.parentElement?.classList?.contains('o2-tvh') && valNorm === 'Progress') return "进度";
        if (parent.closest?.('.o2-m.all') && valNorm === 'All') return "全部";
        if (pTag === 'B' && parent.parentElement?.classList?.contains('o2-lb') && valNorm === 'Coordinator') return "协调者";
        if (pcl?.contains('o2-mstat')) {
            if (valNorm === 'Coordinator · Working') return "协调者 · 工作中";
            if (valNorm === 'Coordinator') return "协调者";
            if (valNorm === 'Working') return "工作中";
            if (valNorm === 'Needs you') return "需要您确认";
            if (valNorm === 'Retired') return "已退役";
            return null;
        }
        if (pcl?.contains('o2-mts')) {
            const pMatch = valNorm.match(/^(.+?·\\s*)?(\\d+)\\s+posts?$/i);
            if (pMatch) return (pMatch[1] || '') + pMatch[2] + " 条消息";
            return null;
        }
        if (pTestId === 'swarm-member-seen') {
            if (valNorm === 'seen just now') return "刚刚在线";
            const lsMatch = valNorm.match(/^last\\s+seen\\s+(.+)\\s+ago$/i);
            if (lsMatch) return "上次在线: " + formatSwarmDuration(lsMatch[1]) + "前";
            return null;
        }
        if (pTestId === 'swarm-member-channels' && valNorm === 'all channels') return "全部频道";
        if (pcl?.contains('o2-mnow') && valNorm === 'No posts yet') return "暂无消息";
        if (pTag === 'SPAN' && parent.parentElement?.classList?.contains('o2-msec')) {
            if (valNorm === 'Active') return "活跃中";
            if (valNorm === 'Team') return "团队";
            if (valNorm === 'Standing by') return "待命";
            return null;
        }
        if (pTag === 'SPAN' && parent.parentElement?.classList?.contains('o2-mret') && valNorm === 'Retired') return "已退役";
        if (pid === 'toast') {
            if (valNorm === "That link isn't allowed here.") return "此处不允许打开该链接.";
            if (valNorm === 'Opening files needs the app.') return "需要通过应用打开文件.";
            if (valNorm === 'Click a link in the view to open it.') return "请点击视图中的链接以打开.";
            const cpMatch = valNorm.match(/^Copied\\s+"([^"]+)"\\.\\s+Paste\\s+it\\s+in\\s+the\\s+chat\\.$/i);
            if (cpMatch) return '已复制 "' + cpMatch[1] + '". 请在聊天中粘贴.';
            const tpMatch = valNorm.match(/^Type\\s+"([^"]+)"\\s+in\\s+the\\s+chat\\.$/i);
            if (tpMatch) return '请在聊天中输入 "' + tpMatch[1] + '".';
            const ocMatch = valNorm.match(/^Opening\\s+(.+?)['’]s\\s+conversation\\s+needs\\s+the\\s+app\\.$/i);
            if (ocMatch) return "需要通过应用打开 " + ocMatch[1] + " 的会话.";
            const rmRunMatch = valNorm.match(/^(.+?)\\s+runs\\s+on\\s+(.+?);\\s+open\\s+it\\s+there\\.$/i);
            if (rmRunMatch) return rmRunMatch[1] + " 运行在 " + rmRunMatch[2] + " 上; 请在对应设备上打开.";
            return null;
        }
        return null;
    }

    function translateSwarmBoardElementAttributes(el, onlyAttr = null) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
        if (el.hasAttributes && !el.hasAttributes()) return;
        const attrs = onlyAttr ? [onlyAttr] : TRANSLATABLE_ATTRS;
        let attrCache = translatedAttrValues.get(el);
        for (let i = 0; i < attrs.length; i++) {
            const attr = attrs[i];
            const v = el.getAttribute(attr);
            if (!v) continue;
            if (attrCache && attrCache.get(attr) === v) continue;
            if (!ASCII_LETTER_RE.test(v)) {
                if (!attrCache) { attrCache = new Map(); translatedAttrValues.set(el, attrCache); }
                attrCache.set(attr, v);
                continue;
            }
            const target = getSwarmBoardUiTranslation(el, norm(v), v, true, attr);
            if (!attrCache) { attrCache = new Map(); translatedAttrValues.set(el, attrCache); }
            if (target && target !== v) {
                attrCache.set(attr, target);
                el.setAttribute(attr, target);
            } else {
                attrCache.set(attr, v);
            }
        }
    }

    function translateSidePaneControlBanner(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        if (isInBlockedZone(element) || isProseOrAgentMessage(element)) return false;
        const rawText = getBoundedTextContent(element, 12, 180);
        if (!rawText) return false;
        const normalized = norm(rawText);
        const match = normalized.match(/^Stream\\s+and\\s+control\\s+(.+?)\\s+directly\\s+in\\s+the\\s+side\\s+pane(\\.?)$/i);
        if (!match || match[1].length > 80 || /[。，？！?!]|\\.\\s/.test(match[1])) return false;
        const suffix = match[2] ? "." : "";

        const directChildren = Array.from(element.children || []);
        if (directChildren.length === 0) {
            const textNodes = collectTextNodes(element);
            if (textNodes.length < 2) return false;
            let changed = replaceTextNode(textNodes[0], "直接在侧边面板中实时查看并控制 " + match[1] + suffix);
            for (let i = 1; i < textNodes.length; i++) {
                changed = replaceTextNode(textNodes[i], '') || changed;
            }
            return changed ? 'skip_children' : false;
        }
        if (directChildren.length === 1) {
            const childEl = directChildren[0];
            const childTag = childEl.tagName?.toUpperCase();
            if (childTag !== 'SPAN' && childTag !== 'STRONG' && childTag !== 'B' && childTag !== 'CODE') return false;
            const childText = norm(getBoundedTextContent(childEl, 6, 80) || '');
            if (!childText || childText.length > 80) return false;
            const childNodes = Array.from(element.childNodes || []);
            const elIdx = childNodes.indexOf(childEl);
            if (elIdx < 0) return false;
            const beforeText = norm(childNodes.slice(0, elIdx).filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.nodeValue || '').join(''));
            const afterText = norm(childNodes.slice(elIdx + 1).filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.nodeValue || '').join(''));
            if (!/^Stream\\s+and\\s+control$/i.test(beforeText)) return false;
            if (!/^directly\\s+in\\s+the\\s+side\\s+pane\\.?$/i.test(afterText)) return false;
            const dotSuffix = /\\.$/.test(afterText) ? "." : suffix;
            const setRangeText = (nodes, startIdx, endIdx, targetText) => {
                let changed = false;
                let assigned = false;
                for (let i = startIdx; i < endIdx; i++) {
                    const n = nodes[i];
                    if (n.nodeType !== Node.TEXT_NODE) continue;
                    const val = assigned ? "" : targetText;
                    assigned = true;
                    changed = replaceTextNode(n, val) || changed;
                }
                return changed;
            };
            let changed = false;
            changed = setRangeText(childNodes, 0, elIdx, "直接在侧边面板中实时查看并控制 ") || changed;
            changed = setRangeText(childNodes, elIdx + 1, childNodes.length, dotSuffix) || changed;
            return changed ? 'skip_children' : false;
        }
        return false;
    }

    function translateSpecialContainers(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;
        if (!element.childNodes || element.childNodes.length === 0) return false;
        if (element.children && element.children.length > 8) return false;

        if ((!element.children || element.children.length === 0) && element.childNodes.length === 1) {
            const firstChild = element.firstChild;
            if (!firstChild || firstChild.nodeType !== Node.TEXT_NODE) return false;
            const singleVal = firstChild.nodeValue || '';
            if (singleVal.length <= 160 && translatedValues.get(firstChild) !== singleVal && ACTIVITY_THINKING_CANDIDATE_RE.test(singleVal)) {
                const singleNorm = norm(singleVal);
                const activityTrans = getActivityAndThinkingUiTranslation(firstChild, singleNorm);
                if (activityTrans) {
                    replaceTextNode(firstChild, activityTrans);
                    return 'skip_children';
                }
                if (isCollapsibleActivityHeader(singleNorm)) {
                    return 'skip_children';
                }
            }
            if (singleVal.length <= 40 && /^(\\+)?\\s*\\d+\\s+more\\s+lines?$/i.test(singleVal.trim())) {
                return translateCompactCountLabelContainer(element);
            }
            if (singleVal.length <= 8 && element.tagName?.toUpperCase() === 'SPAN' && /^OR$/i.test(singleVal.trim())) {
                if (isInBlockedZone(element)) return false;
                return translateBusinessSsoOrDivider(element);
            }
            if (element.getAttribute?.('data-testid') === 'agent-loading') {
                if (isInBlockedZone(element)) return false;
                return translateAgentLoadingStatus(element);
            }
            if (singleVal.length <= 1600 && /(?:baseline quota|基础配额)/i.test(singleVal)) {
                if (isInBlockedZone(element)) return false;
                return translateBaselineQuotaNotice(element);
            }
            return false;
        }

        if (element.getAttribute?.("data-testid") === "side-question-origin") {
            for (const attr of ["title", "aria-label"]) {
                const v = element.getAttribute(attr);
                if (!v) continue;
                const transAttr = translateSideQuestionOriginAttr(v, element);
                if (transAttr && transAttr !== v) {
                    element.setAttribute(attr, transAttr);
                }
            }
            const spans = Array.from(element.children || []).filter(ch => ch.tagName?.toUpperCase() === "SPAN");
            for (const span of spans) {
                for (const child of Array.from(span.childNodes || [])) {
                    if (child.nodeType !== Node.TEXT_NODE) continue;
                    const textVal = norm(child.nodeValue || "");
                    if (!textVal) continue;
                    const trans = getSideQuestionOriginTextNodeTranslation(child, textVal);
                    if (trans) {
                        replaceTextNode(child, trans);
                    }
                }
            }
            return "skip_children";
        }

        const rawText = getBoundedTextContent(element, 36, 1600);
        if (rawText === null) return false;
        const textLength = rawText.length;
        if (textLength === 0) return false;
        const isFoldButton = textLength <= 40 && /^(\\+)?\\s*\\d+\\s+more\\s+lines?$/i.test(rawText);
        if (isInBlockedZone(element) && !isFoldButton) return false;

        if (textLength <= 160 && /^(?:Thought\\s+(?:for|Process)|Thinking(?:\\s+for|(?:\\s*\\.)+|\\s*…)?)/i.test(rawText.trim())) {
            // Let child text nodes translate thinking header and mark only the thought body sibling
        }
        if (textLength <= 320 && (element.getAttribute?.('data-testid') === 'swarm-empty-body' || element.id === 'empty-body' || /(?:Swarms\\s+started\\s+in\\s+this\\s+conversation|Open\\s+this\\s+pane\\s+from\\s+a\\s+conversation)/i.test(rawText))) {
            const swarmEmptyRes = translateSwarmBoardEmptyBody(element);
            if (swarmEmptyRes) return swarmEmptyRes;
        }
        if (textLength <= 180 && /Stream\\s+and\\s+control\\s+.+?\\s+directly\\s+in\\s+the\\s+side\\s+pane/i.test(rawText)) {
            const sidePaneRes = translateSidePaneControlBanner(element);
            if (sidePaneRes) return sidePaneRes;
        }
        let translated = false;
        const isSpan = element.tagName?.toUpperCase() === 'SPAN';

        if (textLength <= 160 && /(?:(?:Also\\s+modified|Modified)\\s+in|修改于|也修改于)/i.test(rawText)) {
            translated = translateSettingOverrides(element) || translated;
        }
        if (isSpan && textLength <= 360 && /(?:Also includes|when working in this|在此(?:项目|工作区)中工作时还包括)/i.test(rawText)) {
            translated = translateProjectPermissionsSubtitle(element) || translated;
        }
        if (isSpan && textLength <= 320 && /(?:is managed by the|can only be deleted by deleting that automation|自动化管理，只能通过删除该自动化来将其删除)/i.test(rawText)) {
            translated = translateManagedByAutomationNotice(element) || translated;
        }
        if (textLength <= 120 && /(?:Daily|Weekly|Monthly|每[天周月]|Mondays?|Tuesdays?|Wednesdays?|Thursdays?|Fridays?|Saturdays?|Sundays?|Weekdays|Weekends)(?:\\s+on)?(?:\\s+(?:[A-Za-z]+|星期[一二三四五六日]))?\\s*(?:around|at|在)/i.test(rawText)) {
            translated = translateAutomationScheduleContainer(element) || translated;
        }
        if (textLength <= 260 && /(?:Search conversations with|View archived in the sidebar|使用左上角的|中查看已归档会话)/i.test(rawText)) {
            translated = translateSearchAndArchivedGuideNotice(element) || translated;
        }
        if (textLength <= 120 && /(?:Learn more about|了解更多关于)\\s+(?:Default|Full machine|Turbo mode|Custom|Inherit Global|默认|全机访问|极速模式|自定义|继承全局)/i.test(rawText)) {
            translated = translateLearnMoreAboutPresetContainer(element) || translated;
        }

        if (textLength <= 300 && /(?:archived conversations?|已归档.*(?:会话|对话)|^(?:History|历史记录)[.。]?$)/i.test(rawText.trim())) {
            translated = translateArchivedConversationNotice(element) || translated;
        }
        if (textLength <= 320 && /(?:Input disabled because|输入已禁用[，,]因为|does not exist|Create the folder in this)/i.test(rawText)) {
            translated = translateInputDisabledNotice(element) || translated;
        }
        if (textLength <= 120 && /(?:with the same folders? exists|A similar.*exists|已存在包含相同文件夹|已存在类似)/i.test(rawText)) {
            translated = translateDuplicateProjectInlineWarning(element) || translated;
        }
        if (textLength <= 260 && /(?:already exists for this (?:folder|combination of folders)|已存在于此文件夹中|已存在于这些文件夹组合中)/i.test(rawText) &&
            /(?:Would you like to continue using it or make a new one\\?|您是否希望继续使用该项目)/i.test(rawText)) {
            translated = translateDuplicateProjectModalNotice(element) || translated;
        }
        if (textLength <= 80 && /(?:Show\\s+\\d+\\s+more|显示另外\\s+\\d+\\s+个)/i.test(rawText)) {
            translated = translateShowMoreStatus(element) || translated;
        }
        if (textLength <= 1600 && /(?:baseline quota|基础配额)/i.test(rawText)) {
            translated = translateBaselineQuotaNotice(element) || translated;
        }
        if (textLength <= 800 && /(?:weekly limit|每周配额)/i.test(rawText)) {
            translated = translateQuotaNoticeContainer(element) || translated;
        }
        if (textLength >= 25 && textLength <= 1400 && SKILL_PICKER_CONTAINER_REGEX.test(rawText)) {
            translated = translateSkillPickerEntry(element) || translated;
        }
        if (textLength <= 240 &&
            /(?:\\bCommit\\b|提交)/i.test(rawText) &&
            /(?:files?\\s*changes?|个文件.*更改)/i.test(rawText) &&
            /(?:\\bto\\b|提交到)/i.test(rawText)) {
            translated = (translateCommitSummaryContainer(element) === true) || translated;
        }
        if (textLength <= 80 && /(?:Working|处理中|工作中)/i.test(rawText)) {
            translated = translateAgentLoadingStatus(element) || translated;
            translated = translateWorkingStatusContainer(element) || translated;
        }
        if (textLength <= 60 && /^(?:No\\s+automations\\s+yet|No\\s+runs\\s+yet)$/i.test(rawText.trim())) {
            translated = translateEmptyStateStatus(element) || translated;
        }
        if (textLength <= 140 && /(?:Repeat every|每隔)/i.test(rawText) && /(?:hour|day|week|month|小时|天|周|月)/i.test(rawText) && /(?:on the|at|\\b(?:1st|2nd|3rd|[4-9]th|[12]\\dth|3[01]st)\\b)/i.test(rawText)) {
            translated = translateAutomationScheduleBuilderContainer(element) || translated;
        }
        if (textLength <= 120 && (/\\d/.test(rawText) || /(?:See all|Show\\s+(?:all|submitted|more)|Hide\\s+non-admin|Reset\\s*[（(]|Add\\s*[（(]|Generation\\s+Steps|Handler\\s*#|显示(?:全部|已提交|更多))/i.test(rawText)) && /(?:\\bresults?\\b|个结果|(?:Comments?|评论)\\s*[（(]\\s*\\d+|\\btools?\\b|\\bComments?\\b|on for this conversation|(?:\\d+\\s+)?(?:Side Questions?|侧边提问)(?:\\s*[（(]\\s*\\d+|\\b)|Listed|列出了|[（(]\\s*\\d+\\s*(?:subagents?|个?\\s*子智能体)|\\baccounts\\b|个账号|See all|Show\\s+(?:all|submitted|more)|Hide\\s+non-admin|Reset\\s*[（(]|Add\\s*[（(]|Generation\\s+Steps|Handler\\s*#|Stop\\s+\\d+\\s+selected|banked\\s+resets?|cookies?\\s+for|显示(?:全部|已提交|更多)|See\\s+\\d+\\s+more|查看另外|\\bmore\\s+lines?\\b|行代码|%\\s+left\\b)/i.test(rawText)) {
            translated = translateCompactCountLabelContainer(element) || translated;
        }
        if (textLength <= 240 &&
            /^(?:\\d+\\s+|Found\\s+|Killed\\s+|已中止\\s+|Messaged?\\s+|Error\\s+from\\s+|Timed\\s+\\d+|Goals?\\s+\\d+|View\\s+\\d+|Questions?\\s+\\d+|Side\\s+question\\s+|Asked\\s+\\d+)/i.test(rawText.trim())) {
            translated = translateDynamicSubagentStatusContainer(element) || translated;
        }
        if (textLength <= 600 &&
            /(?:Permanently delete|\\bincluding\\b|\\bactive conversations?\\b|\\barchived conversations?\\b|永久删除|，包含)/i.test(rawText)) {
            translated = translateProjectDeleteSummary(element) || translated;
        }
        if (textLength <= 600 &&
            /(?:This will permanently delete|这将永久删除|within it)/i.test(rawText) &&
            /(?:active (?:conversations?|chats?)|archived (?:conversations?|chats?)|个活跃会话|个已归档会话|within it)/i.test(rawText)) {
            translated = translatePermanentlyDeleteNotice(element) || translated;
        }
        if (textLength <= 600 &&
            /(?:This will archive|这将归档)/i.test(rawText) &&
            /(?:conversations?|chats?|会话|within it)/i.test(rawText)) {
            translated = translateArchiveNotice(element) || translated;
        }
        if (element.getAttribute?.('data-testid') === 'plan-command-fyi-alert' ||
            (textLength <= 250 && /(?:Type|类型|键入)\\s*\\/\\s*(?:and\\s+select|并选择)\\s*plan/i.test(rawText))) {
            translated = translatePlanCommandAlert(element) || translated;
        }
        if (textLength <= 300 &&
            /(?:Visit|访问)\\s*(?:Legal Help|法律帮助)/i.test(rawText) &&
            /(?:to ask for content changes for legal reasons|出于法律原因)/i.test(rawText)) {
            translated = translateLegalHelpNotice(element) || translated;
        }
        if (textLength <= 8 && isSpan && /^OR$/i.test(rawText.trim())) {
            translated = translateBusinessSsoOrDivider(element) || translated;
        }
        return translated;
    }

    function getCombinedStatusTranslation(value, element = null) {
        const normalized = norm(value);
        if (!normalized) return null;
        if (!/^[a-zA-Z]+$/.test(normalized)) {
            if (map.has(normalized)) return map.get(normalized);
            if (lowerMap.has(normalized.toLowerCase())) return lowerMap.get(normalized.toLowerCase());
        }

        const versionControlTranslation = getVersionControlUiTranslation(normalized);
        if (versionControlTranslation) return versionControlTranslation;

        const automationScheduleTranslation = getAutomationScheduleTranslation(normalized);
        if (automationScheduleTranslation) return automationScheduleTranslation;

        const bulletedStatusTranslation = getBulletedStatusTranslation(normalized);
        if (bulletedStatusTranslation) return bulletedStatusTranslation;

        const workingStatusTranslation = getWorkingStatusTranslation(normalized);
        if (workingStatusTranslation) return workingStatusTranslation;

        const executionTimingTranslation = getExecutionTimingTranslation(normalized);
        if (executionTimingTranslation) return executionTimingTranslation;

        const compactCountLabelTranslation = getCompactCountLabelTranslation(normalized);
        if (compactCountLabelTranslation) return compactCountLabelTranslation;

        const artifactTimestampTranslation = getArtifactTimestampTranslation(normalized);
        if (artifactTimestampTranslation) return artifactTimestampTranslation;

        const quotaNoticeTranslation = getQuotaNoticeTranslation(normalized);
        if (quotaNoticeTranslation) return quotaNoticeTranslation;

        const archivedConversationNoticeTranslation = getArchivedConversationNoticeTranslation(normalized);
        if (archivedConversationNoticeTranslation) return archivedConversationNoticeTranslation;

        const baselineQuotaTranslation = getBaselineQuotaRefreshTranslation(normalized);
        if (baselineQuotaTranslation) return baselineQuotaTranslation;

        const subagentStatusTranslation = getDynamicSubagentStatusTranslation(normalized);
        if (subagentStatusTranslation) return subagentStatusTranslation;

        const bracketedTaskStatusTranslation = getBracketedTaskStatusTranslation(normalized);
        if (bracketedTaskStatusTranslation) return bracketedTaskStatusTranslation;

        const productUiTranslation = getDynamicProductUiTranslation(normalized, element);
        if (productUiTranslation) return productUiTranslation;

        const projectDeleteSummaryTranslation = getProjectDeleteSummaryTranslation(normalized);
        if (projectDeleteSummaryTranslation) return projectDeleteSummaryTranslation;

        const customizationBudgetTranslation = getCustomizationBudgetTranslation(normalized);
        if (customizationBudgetTranslation) return customizationBudgetTranslation;

        const artifactFileCountTranslation = getArtifactFileCountTranslation(normalized);
        if (artifactFileCountTranslation) return artifactFileCountTranslation;

        const commandInputStatusTranslation = getCommandInputStatusTranslation(normalized);
        if (commandInputStatusTranslation) return commandInputStatusTranslation;

        const relativeTimeTranslation = getRelativeTimeTranslation(normalized);
        if (relativeTimeTranslation) return relativeTimeTranslation;

        const showMoreMatch = normalized.match(/^Show\\s+(\\d+)\\s+more(?:\\.\\.\\.|…)?$/i);
        if (showMoreMatch) return "显示另外 " + showMoreMatch[1] + " 个...";

        const geminiAvailableMatch = normalized.match(/^Gemini\\s+(.+?)\\s+is now available$/i);
        if (geminiAvailableMatch) return "Gemini " + geminiAvailableMatch[1] + " 现已可用";

        const toolMatch = normalized.match(/^(\\d+)\\s+tools?\\s+enabled$/i);
        if (toolMatch) return toolMatch[1] + " 个工具已启用";

        const scheduleMatch = normalized.match(/^All (scheduled tasks|automations) run (?:as|with the)\\s+(.+?)(?:\\s+model)?[.。]?$/i);
        if (scheduleMatch) {
            const entity = scheduleMatch[1].toLowerCase() === "automations" ? "自动化" : "计划任务";
            const model = scheduleMatch[2].replace(/[.。]+$/, '').trim();
            if (model) return "所有" + entity + "均以 " + model + " 模型运行";
        }
        const viewArchivedHistMatch = normalized.match(/^View(?:\\s+(\\d+))?\\s+archived conversations?\\s+in\\s+History[.。]?$/i);
        if (viewArchivedHistMatch) {
            return viewArchivedHistMatch[1]
                ? "在“历史记录”中查看 " + viewArchivedHistMatch[1] + " 个已归档会话"
                : "可在“历史记录”中查看已归档的会话";
        }
        const viewArchivedMatch = normalized.match(/^View(?:\\s+(\\d+))?\\s+archived conversations?(?:\\s+in)?$/i);
        if (viewArchivedMatch) {
            const countText = viewArchivedMatch[1] ? " " + viewArchivedMatch[1] + " 个" : "";
            return "查看" + countText + "已归档会话" + (/in$/i.test(normalized) ? "，请前往 " : "");
        }
        const deleteProjectPrefixMatch = normalized.match(/^Are you sure you want to delete\\s+(?:the\\s+|this\\s+)?(project|workspace|项目|工作区)$/i);
        if (deleteProjectPrefixMatch) {
            const scope = /^(?:workspace|工作区)$/i.test(deleteProjectPrefixMatch[1]) ? "工作区" : "项目";
            return "您确定要删除" + scope + (/\\s$/.test(value) ? " " : "");
        }

        return null;
    }

    function translateCombinedTextChildren(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE || !element.childNodes || element.childNodes.length < 2) {
            return false;
        }

        let hasAdjacentTextNodes = false;
        for (let i = 0; i < element.childNodes.length - 1; i++) {
            if (element.childNodes[i].nodeType === Node.TEXT_NODE && element.childNodes[i + 1].nodeType === Node.TEXT_NODE) {
                hasAdjacentTextNodes = true;
                break;
            }
        }
        if (!hasAdjacentTextNodes) return false;
        if (isInBlockedZone(element) || isProseOrAgentMessage(element)) return false;

        const boundedText = getBoundedTextContent(element, 16, 240);
        if (boundedText !== null && getCompactCountLabelTranslation(boundedText)) return false;

        let textRun = [];
        const translateRun = () => {
            if (textRun.length < 2) return false;
            const original = textRun.map(textNode => textNode.nodeValue || '').join('');
            const translated = getCombinedStatusTranslation(original, element);
            if (!translated || translated === original) return false;
            replaceTextNode(textRun[0], translated);
            for (let i = 1; i < textRun.length; i++) replaceTextNode(textRun[i], '');
            return true;
        };

        for (const child of element.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) {
                textRun.push(child);
                continue;
            }
            if (translateRun()) return true;
            textRun = [];
        }
        return translateRun();
    }

    function translateQuestionnaireOptionLabel(node, value) {
        const normalized = norm(value);
        const bilingualMatch = normalized.match(/^(.+?[\\u3400-\\u9fff].*?)\\s*[（(]([A-Za-z][A-Za-z0-9 .,'’/&+:#-]*)[)）]$/);
        if (!bilingualMatch) return null;

        let current = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        let optionRow = null;
        for (let depth = 0; current && depth < 6; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            const rawRow = getBoundedTextContent(current, 24, normalized.length + 64);
            if (rawRow === null) break;
            const rowText = norm(rawRow);
            const isCompactLabelRow = rowText.endsWith(normalized)
                && rowText.length <= normalized.length + 32;
            const isInteractive = isCompactLabelRow
                && current.matches?.('button, [role="button"], [role="option"], [role="radio"], [role="checkbox"], [tabindex]');
            const isNumberedRow = isCompactLabelRow && /^\\d+\\s*/.test(rowText);
            if (isInteractive || isNumberedRow) {
                optionRow = current;
                break;
            }
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        if (!optionRow) return null;

        current = optionRow.parentElement || (optionRow.getRootNode?.().host ?? null);
        for (let depth = 0; current && depth < 10; depth++) {
            if (current === document.body || current === document.documentElement || current.id === 'root') break;
            const rawCard = getBoundedTextContent(current, 240, 4000);
            if (rawCard === null) break;
            const cardText = norm(rawCard);
            const hasProgress = /\\b\\d+\\s+of\\s+\\d+\\b/i.test(cardText);
            const hasActions = /(?:Skip|跳过)/i.test(cardText) && /(?:Continue|继续)/i.test(cardText);
            if (cardText.length <= 4000 && hasProgress && hasActions) return bilingualMatch[1].trim();
            current = current.parentElement || (current.getRootNode?.().host ?? null);
        }
        return null;
    }

    function translateFragmentedStatus(node, originalVal) {
        const currentText = norm(originalVal);
        if (!currentText || currentText.length > 120) return null;

        let _prevLoaded = false;
        let _previous = null;
        let _previousText = '';
        const getPrev = () => {
            if (!_prevLoaded) {
                _prevLoaded = true;
                _previous = findPreviousTextNode(node);
                _previousText = _previous ? norm(_previous.nodeValue) : '';
            }
            return _previous;
        };
        const getPrevText = () => {
            getPrev();
            return _previousText;
        };

        if (/^(?:Default|Full machine|Turbo mode|Custom|Inherit Global|默认|全机访问|极速模式|自定义|继承全局)$/i.test(currentText)) {
            const previousText = getPrevText();
            if (/^(?:Learn more about|了解更多关于)$/i.test(previousText)) {
                replaceTextNode(getPrev(), "了解更多关于 ");
                const presetMap = {
                    'default': "默认",
                    'full machine': "全机访问",
                    'turbo mode': "极速模式",
                    'custom': "自定义",
                    'inherit global': "继承全局"
                };
                return presetMap[currentText.toLowerCase()] || currentText;
            }
        }

        if (/^to ask for content changes for legal reasons[.。]?$/i.test(currentText)) {
            const parentText = node && node.parentElement ? (getBoundedTextContent(node.parentElement, 16, 400) || '') : '';
            if (/^(?:Legal Help|法律帮助)$/i.test(getPrevText()) || /(?:Legal Help|法律帮助)/i.test(parentText)) {
                return " 页面";
            }
        }
        if (/^Visit$/i.test(currentText)) {
            const parentText = node && node.parentElement ? (getBoundedTextContent(node.parentElement, 16, 400) || '') : '';
            if (/(?:Legal Help|法律帮助)/i.test(parentText) && /(?:to ask for content changes for legal reasons|出于法律原因)/i.test(parentText)) {
                return "若出于法律原因需要申请更改内容，请访问 ";
            }
        }
        if (/^(?:,?\\s*found here:?|found here:?)$/i.test(currentText)) {
            const parentText = node && node.parentElement ? (getBoundedTextContent(node.parentElement, 16, 500) || '') : '';
            if (/(?:Privacy Policy|隐私政策)/i.test(getPrevText()) || /(?:third party developer tools|第三方开发者工具|policies\\.google\\.com)/i.test(parentText)) {
                return " 保护任何此类数据，具体请参见此处:";
            }
        }
        if (/^Google does not control the availability or functionality of third party developer tools\\.\\s*Your data from third party developer tools connected to your Antigravity instance may be shared with Google\\.\\s*Google will protect any such data in accordance with the$/i.test(currentText)) {
            return "Google 无法控制第三方开发者工具的可用性或功能. 从连接到您 Antigravity 实例的第三方开发者工具中获取的数据可能会与 Google 共享. Google 将根据 ";
        }
        if (/^Google will protect any such data in accordance with the$/i.test(currentText)) {
            const parentText = node && node.parentElement ? (getBoundedTextContent(node.parentElement, 16, 500) || '') : '';
            if (/(?:third party developer tools|第三方开发者工具)/i.test(parentText)) {
                return "Google 将根据 ";
            }
        }

        const commentCountMatch = currentText.match(/^[（(]\\s*(\\d+)\\s*[)）]$/);
        if (commentCountMatch && /^(?:Comments?|评论)$/i.test(getPrevText())) {
            replaceTextNode(getPrev(), "评论");
            return "(" + commentCountMatch[1] + ")";
        }

        if (/^yet$/i.test(currentText)) {
            const prevText = getPrevText();
            const prevNode = getPrev();
            if (/^No\\s+automations?$/i.test(prevText) && prevNode) {
                replaceTextNode(prevNode, "暂无自动化任务");
                return '';
            }
            if (/^No\\s+runs?$/i.test(prevText) && prevNode) {
                replaceTextNode(prevNode, "暂无运行记录");
                return '';
            }
            if (/^(?:automations?|runs?)$/i.test(prevText) && prevNode) {
                const noNode = findPreviousTextNode(prevNode);
                if (noNode && /^No$/i.test(norm(noNode.nodeValue))) {
                    replaceTextNode(noNode, '');
                    if (/^automations?$/i.test(prevText)) {
                        replaceTextNode(prevNode, "暂无自动化任务");
                    } else if (/^runs?$/i.test(prevText)) {
                        replaceTextNode(prevNode, "暂无运行记录");
                    }
                    return '';
                }
            }
        }

        if (/^Comments?$/i.test(currentText)) {
            const prevText = getPrevText();
            if (/^\\d+$/.test(prevText)) {
                return "条评论";
            }
        }

        const statusItemMatch = currentText.match(STATUS_ITEM_REGEX);
        if (statusItemMatch && getPrev()) {
            const previousText = getPrevText();
            if (/^(?:Explored|Exploring|ran|run|executed|edited|editing)\\s+\\d+$/i.test(previousText) || /^\\d+$/.test(previousText)) {
                return null;
            }
        }

        let statusMatch = currentText.match(/^(?:subagents?|子智能体)(?:\\s*([>›❯〉→]))?$/i);
        if (statusMatch) {
            const previous = getPrev();
            const previousText = getPrevText();
            if (/^Found$/i.test(previousText)) {
                replaceTextNode(previous, "已找到");
                return "子智能体" + (statusMatch[1] ? " " + statusMatch[1] : "");
            }
            if (/^\\d+$/.test(previousText)) {
                const foundNode = findPreviousTextNode(previous);
                if (foundNode && /^Found$/i.test(norm(foundNode.nodeValue))) {
                    replaceTextNode(foundNode, "找到 ");
                    return " 个子智能体" + (statusMatch[1] ? " " + statusMatch[1] : "");
                }
                if (foundNode && /^(?:Killed|已中止)$/i.test(norm(foundNode.nodeValue))) {
                    replaceTextNode(foundNode, "已中止 ");
                    return " 个子智能体" + (statusMatch[1] ? " " + statusMatch[1] : "");
                }
            }
        }

        statusMatch = currentText.match(/^(?:Browsers?|浏览器)(?:\\s*([>›❯〉→]))?$/i);
        if (statusMatch && /^Found$/i.test(getPrevText())) {
            replaceTextNode(getPrev(), "已找到");
            return "浏览器" + (statusMatch[1] ? " " + statusMatch[1] : "");
        }

        statusMatch = currentText.match(/^(\\d+)\\s+subagents?(?:\\s*([>›❯〉→]))?$/i);
        if (statusMatch) {
            const previous = getPrev();
            const previousText = getPrevText();
            if (/^Found$/i.test(previousText)) {
                replaceTextNode(previous, "找到");
                return " " + statusMatch[1] + " 个子智能体" + (statusMatch[2] ? " " + statusMatch[2] : "");
            }
            if (/^(?:Killed|已中止)$/i.test(previousText)) {
                replaceTextNode(previous, "已中止");
                return " " + statusMatch[1] + " 个子智能体" + (statusMatch[2] ? " " + statusMatch[2] : "");
            }
        }

        statusMatch = currentText.match(/^(\\d+)\\s+(seconds?|minutes?|hours?)(?:\\s*([>›❯〉→]))?$/i);
        if (statusMatch && /^Timed$/i.test(getPrevText())) {
            const unit = /^second/i.test(statusMatch[2]) ? "秒" : /^minute/i.test(statusMatch[2]) ? "分钟" : "小时";
            replaceTextNode(getPrev(), "耗时");
            return " " + statusMatch[1] + " " + unit + (statusMatch[3] ? " " + statusMatch[3] : "");
        }
        statusMatch = currentText.match(/^(seconds?|minutes?|hours?)(?:\\s*([>›❯〉→]))?$/i);
        if (statusMatch && /^\\d+$/.test(getPrevText())) {
            const timedNode = findPreviousTextNode(getPrev());
            if (timedNode && /^Timed$/i.test(norm(timedNode.nodeValue))) {
                const unit = /^second/i.test(statusMatch[1]) ? "秒" : /^minute/i.test(statusMatch[1]) ? "分钟" : "小时";
                replaceTextNode(timedNode, "耗时 ");
                return " " + unit + (statusMatch[2] ? " " + statusMatch[2] : "");
            }
        }

        statusMatch = currentText.match(/^Root\\s+Agent(?:\\s*([>›❯〉→]))?$/i);
        if (statusMatch && /^Messaged$/i.test(getPrevText())) {
            replaceTextNode(getPrev(), "已向");
            return "主智能体发送消息" + (statusMatch[1] ? " " + statusMatch[1] : "");
        }

        statusMatch = currentText.match(/^(\\d+)\\s+active\\s+goals?$/i);
        if (statusMatch && /^(\\d+)\\s+tasks?\\s+running,?$/i.test(getPrevText())) {
            const taskCount = getPrevText().match(/^(\\d+)/)[1];
            replaceTextNode(getPrev(), taskCount + " 个任务正在运行，");
            return statusMatch[1] + " 个活跃目标";
        }
        if (/^active\\s+goals?$/i.test(currentText) && /^\\d+$/.test(getPrevText())) {
            return " 个活跃目标";
        }

        if (/^found$/i.test(currentText) && getPrevText() === "项目") {
            const noNode = findPreviousTextNode(getPrev());
            if (noNode && /^No$/i.test(norm(noNode.nodeValue))) {
                replaceTextNode(noNode, '');
                replaceTextNode(getPrev(), "未找到项目");
                return '';
            }
        }

        if (/^(?:when not in a project|in this project|in this workspace|in this conversation)$/i.test(currentText) && getPrev()) {
            const previous = getPrev();
            const previousText = getPrevText();
            const isAllow = /^(?:Yes, and always allow|是，且始终允许)$/i.test(previousText);
            const isSaveRule = /^(?:Yes, save rule|是，保存规则)$/i.test(previousText);
            if (isAllow || isSaveRule) {
                let scopeTrans = "";
                if (/^in this project$/i.test(currentText)) scopeTrans = "在此项目中";
                else if (/^when not in a project$/i.test(currentText)) scopeTrans = "在不属于任何项目时";
                else if (/^in this workspace$/i.test(currentText)) scopeTrans = "在此工作区中";
                else if (/^in this conversation$/i.test(currentText)) scopeTrans = "在此会话中";

                if (isAllow) {
                    replaceTextNode(previous, "是，且" + scopeTrans + "始终允许");
                } else {
                    replaceTextNode(previous, "是，" + scopeTrans + "保存规则");
                }
                return '';
            }
        }

        if (/^s\\s+enabled$/i.test(currentText) && getPrev()) {
            const countAndTool = getPrevText().match(/^(\\d+)\\s+tools?$/i);
            if (countAndTool) {
                replaceTextNode(getPrev(), countAndTool[1] + " 个工具已启用");
                return '';
            }
        }

        const isEnabledSuffix = /^s\\s+enabled$/i.test(currentText) || /^enabled$/i.test(currentText);
        if (isEnabledSuffix && getPrev()) {
            const previous = getPrev();
            let toolNode = previous;
            let toolText = getPrevText();

            if (/^s$/i.test(toolText) && /^enabled$/i.test(currentText)) {
                toolNode = findPreviousTextNode(previous);
                toolText = toolNode ? norm(toolNode.nodeValue) : '';
                replaceTextNode(previous, '');
            }

            const countNode = toolNode ? findPreviousTextNode(toolNode) : null;
            const countText = countNode ? norm(countNode.nodeValue) : '';
            if (/^(?:tool|tools|工具)$/i.test(toolText) && /^\\d+$/.test(countText)) {
                replaceTextNode(toolNode, '');
                return " 个工具已启用";
            }
        }

        if (currentText.length <= 40 && !/[\\u4e00-\\u9fff]/.test(currentText) &&
            node.previousSibling &&
            node.parentElement && node.parentElement.childNodes && node.parentElement.childNodes.length >= 2 &&
            node.parentElement.childNodes.length <= 8) {
            const ps = node.previousSibling;
            const maybeSchedPrefix = ps.nodeType === Node.TEXT_NODE
                ? (ps.nodeValue || '').includes("所有计划任务均以")
                : (ps.tagName?.toUpperCase() !== 'SVG' && (getBoundedTextContent(ps, 4, 40) || '').includes("所有计划任务均以"));
            if (maybeSchedPrefix && getPrevText() === "所有计划任务均以") {
                const model = currentText.replace(/[.。]+$/, '').trim();
                if (model) return model + " 模型运行";
            }
        }

        if (/^[.。]$/.test(currentText) && /模型运行$/.test(getPrevText())) {
            return '';
        }

        if (/^\\?\\s*(?:This action cannot be undone\\.?)?$/i.test(currentText) && getPrev()) {
            let candidate = getPrev();
            for (let i = 0; i < 6 && candidate; i++) {
                if (/^您确定要删除(?:计划)?任务$/.test(norm(candidate.nodeValue))) {
                    return /This action cannot be undone/i.test(currentText)
                        ? " 吗? 此操作无法撤销"
                        : " 吗?";
                }
                candidate = findPreviousTextNode(candidate);
            }
        }

        const deletePrefixMatch = currentText.match(/^Are you sure you want to delete(?:\\s+(?:the|this))?(?:\\s+(project|workspace|项目|工作区))?$/i);
        if (deletePrefixMatch) {
            let container = node && node.parentElement;
            for (let depth = 0; depth < 3 && container; depth++) {
                if (container === document.body || container === document.documentElement) break;
                const containerText = getBoundedTextContent(container, 16, 320) || '';
                if (/^Are you sure you want to delete\\s+(?:the\\s+|this\\s+)?(?:project|workspace|项目|工作区)\\s+.+\\?$/i.test(containerText)) {
                    if (deletePrefixMatch[1]) {
                        const scope = /^(?:workspace|工作区)$/i.test(deletePrefixMatch[1]) ? "工作区" : "项目";
                        return "您确定要删除" + scope + (/\\s$/.test(originalVal) ? " " : "");
                    }
                    return "您确定要删除";
                }
                container = container.parentElement;
            }
        }

        if (/^(?:project|workspace)$/i.test(currentText) && getPrev()) {
            let candidate = getPrev();
            for (let i = 0; i < 4 && candidate; i++) {
                const candidateText = norm(candidate.nodeValue);
                if (/^您确定要删除\\s*$/.test(candidateText) || /^Are you sure you want to delete(?:\\s+(?:the|this))?$/i.test(candidateText)) {
                    return /workspace/i.test(currentText) ? "工作区 " : "项目 ";
                }
                candidate = findPreviousTextNode(candidate);
            }
        }

        if (currentText === '?' && getPrev()) {
            let candidate = getPrev();
            let hasProjectScope = false;
            for (let i = 0; i < 8 && candidate; i++) {
                const candidateText = norm(candidate.nodeValue);
                if (/^(?:project|workspace|项目|工作区)$/i.test(candidateText)) {
                    hasProjectScope = true;
                } else if (candidateText === "您确定要删除" && hasProjectScope) {
                    return " 吗?";
                } else if (/^您确定要删除(?:项目|工作区)$/.test(candidateText)) {
                    return " 吗?";
                }
                candidate = findPreviousTextNode(candidate);
            }
        }

        if (/^(?:Daily|Weekly|Monthly)$/i.test(currentText)) {
            const parent = node.parentElement;
            const outer = (parent && parent.parentElement) || parent;
            const containerText = outer ? (getBoundedTextContent(outer, 16, 120) || '') : '';
            if (/(?:around|at|在)/i.test(containerText)) {
                const freqMap = {
                    daily: "每天",
                    weekly: "每周",
                    monthly: "每月"
                };
                return freqMap[currentText.toLowerCase()];
            }
        }

        if (/^on$/i.test(currentText) && getPrev()) {
            const prevText = getPrevText();
            const parent = node.parentElement;
            const containerText = parent ? (getBoundedTextContent(parent, 16, 120) || '') : '';
            if (/^(?:每周|Weekly)$/i.test(prevText) && /(?:around|at|在)/i.test(containerText)) {
                const nextSibling = node.nextSibling;
                if (nextSibling && nextSibling.nodeType === Node.TEXT_NODE && nextSibling.nodeValue && nextSibling.nodeValue.trim() === '') {
                    replaceTextNode(nextSibling, '');
                }
                return "";
            }
        }

        if (/^(?:around|at)$/i.test(currentText) && getPrev()) {
            const prevText = getPrevText();
            if (/^(?:每天|每周|每月|Daily|Weekly|Monthly|星期[一二三四五六日]|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|每周星期[一二三四五六日]|Weekly\\s+on\\s+(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday))$/i.test(prevText)) {
                return "在 ";
            }
        }

        const weeklyOnDayMatch = currentText.match(/^Weekly\\s+on\\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i);
        if (weeklyOnDayMatch) {
            const dayMap = {
                monday: "星期一", tuesday: "星期二", wednesday: "星期三",
                thursday: "星期四", friday: "星期五", saturday: "星期六", sunday: "星期日"
            };
            return "每周" + (dayMap[weeklyOnDayMatch[1].toLowerCase()] || weeklyOnDayMatch[1]);
        }

        if (/^Weekly\\s+on$/i.test(currentText)) {
            return "每周";
        }

        if (/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i.test(currentText) && getPrev()) {
            const prevText = getPrevText();
            const parent = node.parentElement;
            const outer = (parent && parent.parentElement) || parent;
            const containerText = outer ? (getBoundedTextContent(outer, 16, 120) || '') : '';
            if ((/^(?:每周|Weekly(?:\\s+on)?|on)$/i.test(prevText)) && /(?:around|at|在)/i.test(containerText)) {
                const dayMap = {
                    monday: "星期一", tuesday: "星期二", wednesday: "星期三",
                    thursday: "星期四", friday: "星期五", saturday: "星期六", sunday: "星期日"
                };
                return dayMap[currentText.toLowerCase()];
            }
        }

        if (/^in$/i.test(currentText)) {
            const previous = getPrev();
            const previousText = getPrevText();
            if (previousText === "个已归档会话" || previousText === "已归档会话" || previousText === "个已归档对话" || previousText === "已归档对话" || previousText === "archived conversation" || previousText === "archived conversations") {
                let viewNode = findPreviousTextNode(previous);
                let hasNumber = false;
                if (viewNode && /^\\d+$/.test(norm(viewNode.nodeValue))) {
                    hasNumber = true;
                    viewNode = findPreviousTextNode(viewNode);
                }
                const articleNodes = [];
                while (viewNode && /^(?:a|an|个)$/i.test(norm(viewNode.nodeValue))) {
                    articleNodes.push(viewNode);
                    viewNode = findPreviousTextNode(viewNode);
                }
                if (viewNode && /^(?:View|视图|查看)$/i.test(norm(viewNode.nodeValue))) {
                    for (const articleNode of articleNodes) replaceTextNode(articleNode, '');
                    replaceTextNode(viewNode, "查看");
                    if (!hasNumber) {
                        replaceTextNode(previous, "已归档的会话");
                    }
                    return "，请前往 ";
                }
            }
        }

        if (/^Powered by Gemini Live\\s*[·•]\\s*You can change this in$/i.test(currentText)) {
            return "由 Gemini Live 提供支持 · 稍后可在 ";
        }

        if (/^later\\.$/i.test(currentText) && getPrev()) {
            const prevText = getPrevText();
            if (/^(?:设置|Settings)$/i.test(prevText)) {
                return " 中进行更改.";
            }
        }

        const termsSubjectMatch = currentText.match(/^([.。]?)\s*Your\s+use\s+is\s+subject\s+to\s+the$/i);
        if (termsSubjectMatch) {
            return (termsSubjectMatch[1] ? ". " : "") + "您对本服务的使用受 ";
        }

        if (/^and$/i.test(currentText)) {
            let prevNode = findPreviousTextNode(node);
            let prevText = prevNode ? norm(prevNode.nodeValue) : '';
            if (!prevText && node && node.previousSibling) {
                prevText = norm(getBoundedTextContent(node.previousSibling, 16, 200) || '');
            }
            let nextNode = findNextTextNode(node);
            let nextText = nextNode ? norm(nextNode.nodeValue) : '';
            if (!nextText && node && node.nextSibling) {
                nextText = norm(getBoundedTextContent(node.nextSibling, 16, 200) || '');
            }
            const parentEl = node && node.parentElement;
            const rawParentText = parentEl ? getBoundedTextContent(parentEl, 64, 2000) : null;
            const parentText = rawParentText !== null ? norm(rawParentText) : '';
            if ((/(?:Terms of Service|服务条款)/i.test(prevText) || /(?:Terms of Service|服务条款)/i.test(parentText)) &&
                (/(?:Privacy Policy|隐私政策)/i.test(nextText) || /(?:Privacy Policy|隐私政策)/i.test(parentText))) {
                return "及";
            }
        }

        if (/^Back\\s+to$/i.test(currentText) && !isContentBodyContainer(node)) {
            const next = findNextTextNode(node);
            const nextText = next ? norm(next.nodeValue) : '';
            if (nextText) {
                let container = node.parentElement;
                for (let depth = 0; container && depth < 2; depth++) {
                    if (container === document.body || container === document.documentElement) break;
                    const cText = getBoundedTextContent(container, 12, 160);
                    if (cText !== null && (!container.children || container.children.length <= 6) && /^Back\\s+to\\s+\\S/i.test(norm(cText))) {
                        return "返回";
                    }
                    container = container.parentElement || (container.getRootNode?.().host ?? null);
                }
            }
        }

        return null;
    }

    // mode: 'full' (all dynamic + dict), 'editable' (vc + product + shortcut + dict), 'placeholder' (searching + placeholder-only product + dict)
    function translateSingleElementAttr(node, attr, mode) {
        const v = node.getAttribute(attr);
        if (!v) return;
        let attrCache = translatedAttrValues.get(node);
        if (attrCache && attrCache.get(attr) === v) return;
        if (!ASCII_LETTER_RE.test(v)) {
            if (!attrCache) { attrCache = new Map(); translatedAttrValues.set(node, attrCache); }
            attrCache.set(attr, v);
            return;
        }
        const t = norm(v);
        const tLower = t.toLowerCase();
        let target = null;

        if (mode === 'placeholder') {
            const searchingTrans = getSearchingStatusTranslation(t);
            if (searchingTrans && searchingTrans !== v) {
                target = searchingTrans;
            } else if (attr === 'placeholder' || attr === 'aria-placeholder' || attr === 'data-placeholder') {
                if (!ATTR_DYNAMIC_OVERRIDE_KEYS.has(tLower) && node.getAttribute?.('data-testid') !== 'side-question-origin') {
                    target = map.get(t) || lowerMap.get(tLower) || null;
                }
                if (!target) {
                    target = getDynamicProductUiTranslation(t, node)
                        || map.get(t)
                        || lowerMap.get(tLower);
                }
            }
        } else if (mode === 'editable') {
            if (!ATTR_DYNAMIC_OVERRIDE_KEYS.has(tLower) && node.getAttribute?.('data-testid') !== 'side-question-origin') {
                target = map.get(t) || lowerMap.get(tLower) || null;
            }
            if (!target) {
                target = getVersionControlUiTranslation(t)
                    || getDynamicProductUiTranslation(t, node)
                    || translateWithShortcut(t)
                    || map.get(t)
                    || lowerMap.get(tLower);
            }
        } else {
            if (!ATTR_DYNAMIC_OVERRIDE_KEYS.has(tLower) && node.getAttribute?.('data-testid') !== 'side-question-origin') {
                target = map.get(t) || lowerMap.get(tLower) || null;
            }
            if (!target) {
                const searchingTrans = getSearchingStatusTranslation(t);
                if (searchingTrans && searchingTrans !== v) {
                    target = searchingTrans;
                } else {
                    target = getVersionControlUiTranslation(t)
                        || getDynamicSubagentStatusTranslation(t)
                        || getDynamicProductUiTranslation(t, node)
                        || getCompactCountLabelTranslation(t)
                        || translateWithShortcut(t)
                        || map.get(t)
                        || lowerMap.get(tLower);
                }
            }
        }

        if (!attrCache) { attrCache = new Map(); translatedAttrValues.set(node, attrCache); }
        if (target && target !== v) {
            attrCache.set(attr, target);
            node.setAttribute(attr, target);
        } else {
            attrCache.set(attr, v);
        }
    }

    function translateElementAttributes(node, onlyAttr = null) {
        try {
            if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
            if (node.hasAttributes && !node.hasAttributes()) return;
            if (onlyAttr) {
                const cachedAttrs = translatedAttrValues.get(node);
                if (cachedAttrs && cachedAttrs.get(onlyAttr) === node.getAttribute(onlyAttr)) return;
            }
            if (isSwarmBoardDocument()) {
                const swarmBlockedState = getElementBlockedState(node);
                if (swarmBlockedState === 2) {
                    const tag = node.tagName ? node.tagName.toUpperCase() : '';
                    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SVG') {
                        translateSwarmBoardElementAttributes(node, onlyAttr);
                    }
                    return;
                }
                if (swarmBlockedState === 0) {
                    translateSwarmBoardElementAttributes(node, onlyAttr);
                }
                return;
            }
            const attrs = onlyAttr ? [onlyAttr] : TRANSLATABLE_ATTRS;
            const blockedState = getElementBlockedState(node);
            if (blockedState === 2) {
                const tag = node.tagName ? node.tagName.toUpperCase() : '';
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SVG') {
                    const parentState = getElementBlockedState(node.parentElement);
                    const allowFull = tag === 'INPUT' || tag === 'TEXTAREA' || parentState === 0;
                    for (let i = 0; i < attrs.length; i++) {
                        translateSingleElementAttr(node, attrs[i], allowFull ? 'full' : 'placeholder');
                    }
                }
                return;
            }
            if (node.getAttribute('contenteditable') === 'true') {
                for (let i = 0; i < attrs.length; i++) {
                    translateSingleElementAttr(node, attrs[i], 'editable');
                }
                return;
            }
            const attrRole = node.getAttribute ? node.getAttribute('role') : null;
            const attrTag = node.tagName ? node.tagName.toUpperCase() : '';
            const allowFull = (
                blockedState === 0 ||
                attrTag === 'BUTTON' ||
                attrTag === 'SUMMARY' ||
                (attrRole && PROSE_CONTROL_ROLES.has(attrRole)) ||
                attrTag === 'INPUT' ||
                attrTag === 'TEXTAREA' ||
                (blockedState === 3 && (node.hasAttribute('data-tooltip') || node.hasAttribute('aria-label')))
            );
            const mode = allowFull ? 'full' : 'placeholder';
            for (let i = 0; i < attrs.length; i++) {
                translateSingleElementAttr(node, attrs[i], mode);
            }
        } catch (e) {}
    }

    function isPureThoughtSkipContext(el) {
        let curr = el;
        let sawThoughtSkip = false;
        for (let depth = 0; curr && depth < 12; depth++) {
            if (curr === document.body || curr === document.documentElement) break;
            const tag = curr.tagName ? curr.tagName.toUpperCase() : '';
            if (tag && BLOCKED_TAGS_SET.has(tag)) return false;
            const cls = typeof curr.className === 'string' ? curr.className : '';
            if (cls && HARD_PRUNED_CLASS_REGEX.test(cls)) return false;
            if (curr.getAttribute?.('contenteditable') === 'true') return false;
            const testId = curr.getAttribute?.('data-testid');
            if (testId === 'user-input-step') return false;
            if (curr.hasAttribute?.(SKIP_TRANSLATION_ATTR)) {
                sawThoughtSkip = true;
            }
            const prev = curr.previousElementSibling;
            if (prev && prev.hasAttribute?.('data-ag-thought-header') && curr.parentElement && hasOnlyThoughtHeaderAndBody(curr.parentElement)) {
                sawThoughtSkip = true;
            }
            curr = curr.parentElement;
        }
        return sawThoughtSkip;
    }

    function translateModelRetryInsideThought(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        const bounded = getBoundedTextContent(el, 8, 120);
        if (bounded && /Model\\s+unavailable,\\s*retrying\\b/i.test(bounded)) {
            const queue = [el];
            for (let qi = 0; qi < queue.length && qi < 12; qi++) {
                const item = queue[qi];
                for (const child of item.childNodes) {
                    if (child.nodeType === Node.TEXT_NODE) {
                        const tv = child.nodeValue || '';
                        const retryTrans = getModelUnavailableRetryTranslation(tv);
                        if (retryTrans && retryTrans !== tv) {
                            replaceTextNode(child, retryTrans);
                            return true;
                        }
                    } else if (child.nodeType === Node.ELEMENT_NODE && !BLOCKED_TAGS_SET.has((child.tagName || '').toUpperCase())) {
                        queue.push(child);
                    }
                }
            }
            return false;
        }
        let tail = el.lastElementChild;
        for (let d = 0; tail && d < 4; d++) {
            const tailText = getBoundedTextContent(tail, 6, 120);
            if (tailText && /Model\\s+unavailable,\\s*retrying\\b/i.test(tailText)) {
                return translateModelRetryInsideThought(tail);
            }
            tail = tail.lastElementChild;
        }
        return false;
    }

    function hasModelRetryHint(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        const bounded = getBoundedTextContent(el, 8, 120);
        if (bounded && /retrying/i.test(bounded)) return true;
        let tail = el.lastElementChild;
        for (let d = 0; tail && d < 4; d++) {
            const tailText = getBoundedTextContent(tail, 6, 120);
            if (tailText && /retrying/i.test(tailText)) return true;
            tail = tail.lastElementChild;
        }
        return false;
    }

    function translateNode(node, parentContainersScanned = false, visitedElements = null) {
        try {
            if (!node) return;

            if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
                for (const child of node.childNodes) translateNode(child, false, visitedElements);
                return;
            }

            if (node.nodeType === Node.ELEMENT_NODE) {
                if (visitedElements) {
                    if (visitedElements.has(node)) return;
                    visitedElements.add(node);
                }
                if (node.hasAttribute(SKIP_TRANSLATION_ATTR)) {
                    if (!isKupaDeskOwnElement(node) && hasModelRetryHint(node) && isPureThoughtSkipContext(node)) {
                        translateModelRetryInsideThought(node);
                    }
                    return;
                }
                if (isKupaDeskOwnElement(node)) {
                    blockedZoneCache.set(node, -1);
                    return;
                }
                const prev = node.previousElementSibling;
                if (prev && prev.hasAttribute('data-ag-thought-header') && node.parentElement && hasOnlyThoughtHeaderAndBody(node.parentElement) && !containsToolActivityNode(node)) {
                    applyThoughtHardBlock(node);
                    if (hasModelRetryHint(node) && isPureThoughtSkipContext(node)) {
                        translateModelRetryInsideThought(node);
                    }
                    return;
                }

                const tag = node.tagName.toUpperCase();
                const className = typeof node.className === 'string' ? node.className : '';

                if ((className && HARD_PRUNED_CLASS_REGEX.test(className)) || node.hasAttribute('data-line-tokens') || node.getAttribute('data-testid') === 'code-gutter') {
                    if (node.getAttribute('translate') !== 'no') node.setAttribute('translate', 'no');
                    try {
                        if (!node.classList.contains('notranslate')) node.classList.add('notranslate');
                    } catch (e) {}
                    blockedZoneCache.set(node, -1);
                    return;
                }

                let isBlocked = BLOCKED_TAGS_SET.has(tag);
                if (!isBlocked && className) {
                    for (let i = 0; i < BLOCKED_CLASSES.length; i++) {
                        if (className.includes(BLOCKED_CLASSES[i])) {
                            isBlocked = true;
                            break;
                        }
                    }
                }
                if (node.getAttribute('contenteditable') === 'true') {
                    isBlocked = true;
                    if (!node.hasAttributes || node.hasAttributes()) {
                        for (let i = 0; i < TRANSLATABLE_ATTRS.length; i++) {
                            translateSingleElementAttr(node, TRANSLATABLE_ATTRS[i], 'editable');
                        }
                    }
                }

                const shouldMarkBlocked = isBlocked &&
                    (!BLOCKED_TAGS_SET.has(tag) || AUTO_TRANSLATE_PROTECTED_TAGS.has(tag));
                if (shouldMarkBlocked) {
                    if (node.getAttribute('translate') !== 'no') {
                        node.setAttribute('translate', 'no');
                    }
                    try {
                        if (!node.classList.contains('notranslate')) {
                            node.classList.add('notranslate');
                        }
                    } catch (e) {}
                }

                if (BLOCKED_TAGS_SET.has(tag)) {
                    blockedZoneCache.set(node, -1);
                    if (isSwarmBoardDocument()) {
                        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SVG') {
                            translateSwarmBoardElementAttributes(node);
                        }
                        return;
                    }
                    if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SVG') && (!node.hasAttributes || node.hasAttributes())) {
                        const parentBlocked = getElementBlockedState(node.parentElement) !== 0;
                        const allowFull = !parentBlocked || tag === 'INPUT' || tag === 'TEXTAREA';
                        for (let i = 0; i < TRANSLATABLE_ATTRS.length; i++) {
                            translateSingleElementAttr(node, TRANSLATABLE_ATTRS[i], allowFull ? 'full' : 'placeholder');
                        }
                    }
                    return;
                }

                const blockedState = getElementBlockedState(node);
                if (blockedState === 2) {
                    if (hasModelRetryHint(node) && isPureThoughtSkipContext(node)) {
                        translateModelRetryInsideThought(node);
                    }
                    return;
                }
                if (blockedState === 3) {
                    // AI Markdown 正文区：行内/叶子文本标签 O(1) 跳过；容器仅做一次定向按钮/折叠控件查询，兼顾列表内代码块 Copy 与 <details><summary>
                    if (node.hasAttribute('data-tooltip') || node.hasAttribute('aria-label')) {
                        translateElementAttributes(node);
                    }
                    if (PROSE_INLINE_LEAF_TAGS.has(tag)) {
                        return;
                    }
                    if (typeof node.querySelectorAll === 'function') {
                        const ctrls = node.querySelectorAll(PROSE_CONTROL_SELECTOR);
                        for (let ci = 0; ci < ctrls.length; ci++) {
                            translateNode(ctrls[ci], false, visitedElements);
                        }
                    }
                    return;
                }

                if (isSwarmBoardDocument()) {
                    if (translateSwarmBoardContainers(node) === 'skip_children') return;
                    if (blockedState === 0) {
                        translateSwarmBoardElementAttributes(node);
                    }
                    if (node.shadowRoot) translateNode(node.shadowRoot, false, visitedElements);
                    for (const child of node.childNodes) translateNode(child, true, visitedElements);
                    return;
                }

                const isFoldButtonContainer = tag === 'BUTTON' || node.getAttribute?.('role') === 'button';
                if (blockedState === 0 || isFoldButtonContainer) {
                    const specialRes = translateSpecialContainers(node);
                    if (specialRes !== 'skip_children') {
                        translateCombinedTextChildren(node);
                    }
                    if (!node.hasAttributes || node.hasAttributes()) {
                        for (let i = 0; i < TRANSLATABLE_ATTRS.length; i++) {
                            translateSingleElementAttr(node, TRANSLATABLE_ATTRS[i], 'full');
                        }
                    }
                    if (specialRes === 'skip_children') return;
                } else if (!node.hasAttributes || node.hasAttributes()) {
                    for (let i = 0; i < TRANSLATABLE_ATTRS.length; i++) {
                        translateSingleElementAttr(node, TRANSLATABLE_ATTRS[i], 'placeholder');
                    }
                }

                if (node.shadowRoot) translateNode(node.shadowRoot, false, visitedElements);
                for (const child of node.childNodes) translateNode(child, true, visitedElements);

            } else if (node.nodeType === Node.TEXT_NODE) {
                let originalVal = node.nodeValue;
                if (!originalVal || originalVal.trim().length < 1) return;
                if (translatedValues.get(node) === originalVal) return;

                const parentEl = node.parentElement;
                const parentBlockedState = getElementBlockedState(parentEl);
                if (parentBlockedState === 3) {
                    return;
                }
                if (parentBlockedState === 2) {
                    if (originalVal.length <= 96 && /^\\s*Model\\s+unavailable,\\s*retrying\\b/i.test(originalVal) && isPureThoughtSkipContext(parentEl)) {
                        const retryTrans = getModelUnavailableRetryTranslation(originalVal);
                        if (retryTrans && retryTrans !== originalVal) {
                            replaceTextNode(node, retryTrans);
                        }
                    }
                    return;
                }

                if (originalVal.length >= 9 && (originalVal.includes('pack.info') || originalVal.includes('PACK.INFO') || originalVal.toLowerCase().includes('pack.info'))) {
                    if (parentEl) {
                        if (parentEl.getAttribute('translate') !== 'no') {
                            parentEl.setAttribute('translate', 'no');
                        }
                        try {
                            if (!parentEl.classList.contains('notranslate')) {
                                parentEl.classList.add('notranslate');
                            }
                        } catch (e) {}
                    }
                    return;
                }

                if (parentBlockedState === 1 || isInSkillItemContext(node)) {
                    const protectedProductUiTranslation = getProtectedProductUiTranslation(node, originalVal);
                    if (protectedProductUiTranslation) {
                        replaceTextNode(node, protectedProductUiTranslation);
                    }
                    return;
                }

                if (isSwarmBoardDocument()) {
                    if (!parentContainersScanned && translateSwarmBoardContainers(parentEl)) return;
                    const swarmTextTrans = getSwarmBoardUiTranslation(node, norm(originalVal), originalVal, false);
                    if (swarmTextTrans !== null && swarmTextTrans !== undefined && swarmTextTrans !== originalVal) {
                        let finalSwarmText = swarmTextTrans;
                        const leadingMatch = originalVal.match(/^\\s+/);
                        const trailingMatch = originalVal.match(/\\s+$/);
                        if (leadingMatch && !finalSwarmText.startsWith(leadingMatch[0])) {
                            finalSwarmText = leadingMatch[0] + finalSwarmText;
                        }
                        if (trailingMatch && !finalSwarmText.endsWith(trailingMatch[0])) {
                            finalSwarmText = finalSwarmText + trailingMatch[0];
                        }
                        if (finalSwarmText !== originalVal) {
                            replaceTextNode(node, finalSwarmText);
                            return;
                        }
                    }
                    if (parentEl && parentEl.childNodes.length === 1) {
                        translatedValues.set(node, originalVal);
                    }
                    return;
                }

                const origNorm = norm(originalVal);
                if (translateAttachmentMenuFolder(node, origNorm)) return;
                if (translateAutomationNewButton(node, origNorm)) return;
                if (translateSkillPickerNameTextNode(node, origNorm)) return;
                if (translateUsedSkillNameTextNode(node, origNorm)) return;
                if (translateCommitSummaryTextNode(node, origNorm)) return;
                const isSingleTextChild = Boolean(parentEl && (!parentEl.children || parentEl.children.length === 0) && parentEl.childNodes.length === 1);
                if (!parentContainersScanned && translateSpecialContainers(parentEl)) return;
                if (!parentContainersScanned && translateCombinedTextChildren(parentEl)) return;

                let newVal = originalVal;
                const hasRecommended = /^\\(Recommended\\)(?:\\s+|$)/i.test(newVal);
                if (hasRecommended) {
                    newVal = newVal.replace(/^\\(Recommended\\)(?:\\s+|$)/i, '');
                }
                const valNorm = hasRecommended ? norm(newVal) : origNorm;
                if (!valNorm) return;

                if (!ASCII_LETTER_RE.test(valNorm)) {
                    let dynNonAlpha = null;
                    if (/^[（(.。?]/.test(valNorm)) {
                        dynNonAlpha = translateFragmentedStatus(node, originalVal);
                    }
                    if (dynNonAlpha === null && /^[●•·◦∙○\\u2022\\u25CF\\u25CB]/.test(valNorm)) {
                        dynNonAlpha = getBulletedStatusTranslation(valNorm);
                    }
                    if (dynNonAlpha !== null && dynNonAlpha !== undefined) {
                        newVal = dynNonAlpha;
                    }
                    if (hasRecommended) {
                        newVal = '（推荐）' + newVal;
                    }
                    if (newVal !== originalVal) {
                        const leadingMatch = originalVal.match(/^\\s+/);
                        const trailingMatch = originalVal.match(/\\s+$/);
                        if (leadingMatch && !newVal.startsWith(leadingMatch[0])) {
                            newVal = leadingMatch[0] + newVal;
                        }
                        if (trailingMatch && !newVal.endsWith(trailingMatch[0])) {
                            newVal = newVal + trailingMatch[0];
                        }
                        if (newVal !== originalVal) {
                            translatedValues.set(node, newVal);
                            node.nodeValue = newVal;
                            return;
                        }
                    }
                    if (parentEl && parentEl.childNodes.length === 1) {
                        translatedValues.set(node, originalVal);
                    }
                    return;
                }

                const valLower = valNorm.toLowerCase();

                const menuState = inspectContextMenuNode(node);
                if (menuState === 2) return;

                const activityAlreadyChecked = isSingleTextChild && !hasRecommended && originalVal.length <= 160;
                let dynRes;
                if (menuState === 1 && (dynRes = translateContextMenuLabel(valNorm, '')) !== valNorm) {
                    newVal = dynRes;
                } else if (!activityAlreadyChecked && (dynRes = getActivityAndThinkingUiTranslation(node, valNorm))) {
                    newVal = dynRes;
                } else if (!activityAlreadyChecked && isCollapsibleActivityHeader(valNorm)) {
                    return;
                } else if ((dynRes = getAutomationScheduleRowWordTranslation(node, valNorm)) || (dynRes = getWeekdayLetterTranslation(node, valNorm)) || (dynRes = getModelSelectorUiTranslation(node, valNorm))) {
                    newVal = dynRes;
                } else if (map.has(valNorm) && !/^(?:Build With\\b|All (?:automations|scheduled tasks)\\b|Allow reading\\b|No suggestions|Previous match|0 results|Visit$|Browsers?$|enabled$|Usage$)/i.test(valNorm) && isIsolatedUiControlLabel(node, valNorm, originalVal)) {
                    newVal = map.get(valNorm);
                    if ((valNorm === 'Modified in' || valNorm === 'Also modified in') && /\\s$/.test(originalVal)) {
                        newVal += ' ';
                    }
                } else if ((dynRes = translateFragmentedStatus(node, originalVal)) !== null) {
                    newVal = dynRes;
                } else if ((dynRes = translateQuestionnaireOptionLabel(node, valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getTimestampNowTranslation(node, valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getRecentProjectSectionTranslation(node, valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getDeleteTaskConfirmationTranslation(node, valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = translateWithShortcut(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getVersionControlUiTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getBaselineQuotaRefreshTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getDynamicSubagentStatusTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getBracketedTaskStatusTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getBulletedStatusTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getDynamicProductUiTranslation(valNorm, node))) {
                    newVal = dynRes;
                } else if ((dynRes = getProjectDeleteSummaryTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getCustomizationBudgetTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getArtifactFileCountTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getCommandInputStatusTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getRelativeTimeTranslation(valNorm, node))) {
                    newVal = dynRes;
                } else if ((dynRes = getWorkingStatusTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getExecutionTimingTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getSearchingStatusTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getCompactCountLabelTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getArtifactTimestampTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getQuotaNoticeTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getArchivedConversationNoticeTranslation(valNorm))) {
                    newVal = dynRes;
                } else if ((dynRes = getAutomationScheduleTranslation(valNorm, node))) {
                    newVal = dynRes;
                } else if ((dynRes = translateAutomationCustomScheduleUnit(node, valNorm))) {
                    newVal = dynRes;
                } else if (map.has(valNorm) && isIsolatedUiControlLabel(node, valNorm, originalVal)) {
                    newVal = map.get(valNorm);
                    if ((valNorm === 'Modified in' || valNorm === 'Also modified in') && /\\s$/.test(originalVal)) {
                        newVal += ' ';
                    }
                } else if (lowerMap.has(valLower) && isIsolatedUiControlLabel(node, valNorm, originalVal)) {
                    newVal = lowerMap.get(valLower);
                } else if (/^(?:Also\\s+modified|Modified)\\s+in\\s+(\\d+)\\s*(?:projects?|个?项目)$/i.test(valNorm)) {
                    const isAlso = /^Also/i.test(valNorm);
                    newVal = valNorm.replace(/^(?:Also\\s+modified|Modified)\\s+in\\s+(\\d+)\\s*(?:projects?|个?项目)$/i, (m, count) => (isAlso ? "也修改于 " : "修改于 ") + count + " 个项目");
                } else if (/^(?:Also\\s+modified|Modified)\\s+in\\s+(.+)$/i.test(valNorm)) {
                    const isAlso = /^Also/i.test(valNorm);
                    newVal = valNorm.replace(/^(?:Also\\s+modified|Modified)\\s+in\\s+(.+)$/i, (m, target) => {
                        const targetNorm = norm(target);
                        let translatedTarget = target;
                        if (/^untitled\\s+project$/i.test(targetNorm)) {
                            translatedTarget = "无标题项目";
                        } else if (/^outside\\s+of\\s+project$/i.test(targetNorm)) {
                            translatedTarget = "项目外部";
                        }
                        return (isAlso ? "也修改于 " : "修改于 ") + translatedTarget;
                    });
                } else if (/^Gemini\\s+(.+?)\\s+is now available$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^Gemini\\s+(.+?)\\s+is now available$/i, (m, model) => "Gemini " + model + " 现已可用");
                } else if (/^(?:Refreshes in |Resets in |You have (?:used|hit) |Your 5-hour limit )/i.test(valNorm)) {
                    if (/^Refreshes in (\\d+) days?, (\\d+) hours?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Refreshes in (\\d+) days?, (\\d+) hours?$/i, (match, d, h) => d + " 天 " + h + " 小时后刷新");
                    } else if (/^Refreshes in (\\d+) hours?, (\\d+) minutes?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Refreshes in (\\d+) hours?, (\\d+) minutes?$/i, (match, h, m) => h + " 小时 " + m + " 分钟后刷新");
                    } else if (/^Refreshes in (\\d+) days?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Refreshes in (\\d+) days?$/i, (match, d) => d + " 天后刷新");
                    } else if (/^Refreshes in (\\d+) hours?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Refreshes in (\\d+) hours?$/i, (match, h) => h + " 小时后刷新");
                    } else if (/^Refreshes in (\\d+) minutes?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Refreshes in (\\d+) minutes?$/i, (match, m) => m + " 分钟后刷新");
                    } else if (/^Resets in <1m$/i.test(valNorm)) {
                        newVal = "不足 1 分钟后重置";
                    } else if (/^Resets in (?:(\\d+)\\s*(?:d|days?))?\\s*,?\\s*(?:(\\d+)\\s*(?:h|hours?))?\\s*,?\\s*(?:(\\d+)\\s*(?:m|mins?|minutes?))?\\s*,?\\s*(?:(\\d+)\\s*(?:s|secs?|seconds?))?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Resets in (?:(\\d+)\\s*(?:d|days?))?\\s*,?\\s*(?:(\\d+)\\s*(?:h|hours?))?\\s*,?\\s*(?:(\\d+)\\s*(?:m|mins?|minutes?))?\\s*,?\\s*(?:(\\d+)\\s*(?:s|secs?|seconds?))?$/i, (match, d, h, m, s) => {
                            let parts = [];
                            if (d) parts.push(d + " 天");
                            if (h) parts.push(h + " 小时");
                            if (m) parts.push(m + " 分钟");
                            if (s) parts.push(s + " 秒");
                            return parts.length ? parts.join(" ") + "后重置" : match;
                        });
                    } else if (/^You have used some of your weekly limit, it will fully refresh in (\\d+) days?, (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your weekly limit, it will fully refresh in (\\d+) days?, (\\d+) hours?\\.$/i, (match, d, h) => "您已使用部分每周配额，将在 " + d + " 天 " + h + " 小时后完全刷新");
                    } else if (/^You have used some of your weekly limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your weekly limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i, (match, h, m) => "您已使用部分每周配额，将在 " + h + " 小时 " + m + " 分钟后完全刷新");
                    } else if (/^You have used some of your weekly limit, it will fully refresh in (\\d+) days?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your weekly limit, it will fully refresh in (\\d+) days?\\.$/i, (match, d) => "您已使用部分每周配额，将在 " + d + " 天后完全刷新");
                    } else if (/^You have used some of your weekly limit, it will fully refresh in (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your weekly limit, it will fully refresh in (\\d+) hours?\\.$/i, (match, h) => "您已使用部分每周配额，将在 " + h + " 小时后完全刷新");
                    } else if (/^You have used some of your weekly limit, it will fully refresh in (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your weekly limit, it will fully refresh in (\\d+) minutes?\\.$/i, (match, m) => "您已使用部分每周配额，将在 " + m + " 分钟后完全刷新");
                    } else if (/^You have used some of your weekly limit, it will fully refresh in less than a minute\\.$/i.test(valNorm)) {
                        newVal = "您已使用部分每周配额，将在不到 1 分钟后完全刷新";
                    } else if (/^You have used some of your 5-hour limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your 5-hour limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i, (match, h, m) => "您已使用部分 5 小时配额，将在 " + h + " 小时 " + m + " 分钟后完全刷新");
                    } else if (/^You have used some of your 5-hour limit, it will fully refresh in (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your 5-hour limit, it will fully refresh in (\\d+) hours?\\.$/i, (match, h) => "您已使用部分 5 小时配额，将在 " + h + " 小时后完全刷新");
                    } else if (/^You have used some of your 5-hour limit, it will fully refresh in (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have used some of your 5-hour limit, it will fully refresh in (\\d+) minutes?\\.$/i, (match, m) => "您已使用部分 5 小时配额，将在 " + m + " 分钟后完全刷新");
                    } else if (/^You have used some of your 5-hour limit, it will fully refresh in less than a minute\\.$/i.test(valNorm)) {
                        newVal = "您已使用部分 5 小时配额，将在不到 1 分钟后完全刷新";
                    } else if (/^Your 5-hour limit will refresh in (\\d+) days?, (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Your 5-hour limit will refresh in (\\d+) days?, (\\d+) hours?\\.$/i, (match, d, h) => "您的 5 小时配额将在 " + d + " 天 " + h + " 小时后刷新");
                    } else if (/^Your 5-hour limit will refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Your 5-hour limit will refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i, (match, h, m) => "您的 5 小时配额将在 " + h + " 小时 " + m + " 分钟后刷新");
                    } else if (/^Your 5-hour limit will refresh in (\\d+) days?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Your 5-hour limit will refresh in (\\d+) days?\\.$/i, (match, d) => "您的 5 小时配额将在 " + d + " 天后刷新");
                    } else if (/^Your 5-hour limit will refresh in (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Your 5-hour limit will refresh in (\\d+) hours?\\.$/i, (match, h) => "您的 5 小时配额将在 " + h + " 小时后刷新");
                    } else if (/^Your 5-hour limit will refresh in (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Your 5-hour limit will refresh in (\\d+) minutes?\\.$/i, (match, m) => "您的 5 小时配额将在 " + m + " 分钟后刷新");
                    } else if (/^Your 5-hour limit will refresh in less than a minute\\.$/i.test(valNorm)) {
                        newVal = "您的 5 小时配额将在不到 1 分钟后刷新";
                    } else if (/^You have hit your 5-hour limit, it will refresh in (\\d+) days?, (\\d+) hours?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your 5-hour limit, it will refresh in (\\d+) days?, (\\d+) hours?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i, (match, d, h) => "您已达到 5 小时配额限制，将在 " + d + " 天 " + h + " 小时后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.");
                    } else if (/^You have hit your 5-hour limit, it will refresh in (\\d+) hours?, (\\d+) minutes?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your 5-hour limit, it will refresh in (\\d+) hours?, (\\d+) minutes?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i, (match, h, m) => "您已达到 5 小时配额限制，将在 " + h + " 小时 " + m + " 分钟后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.");
                    } else if (/^You have hit your 5-hour limit, it will refresh in (\\d+) days?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your 5-hour limit, it will refresh in (\\d+) days?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i, (match, d) => "您已达到 5 小时配额限制，将在 " + d + " 天后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.");
                    } else if (/^You have hit your 5-hour limit, it will refresh in (\\d+) hours?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your 5-hour limit, it will refresh in (\\d+) hours?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i, (match, h) => "您已达到 5 小时配额限制，将在 " + h + " 小时后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.");
                    } else if (/^You have hit your 5-hour limit, it will refresh in (\\d+) minutes?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your 5-hour limit, it will refresh in (\\d+) minutes?\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i, (match, m) => "您已达到 5 小时配额限制，将在 " + m + " 分钟后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.");
                    } else if (/^You have hit your 5-hour limit, it will refresh in less than a minute\\. If on a supported paid plan, you can use AI credits in the interim\\.$/i.test(valNorm)) {
                        newVal = "您已达到 5 小时配额限制，将在不到 1 分钟后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.";
                    } else if (/^You have hit your weekly limit, it will fully refresh in (\\d+) days?, (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your weekly limit, it will fully refresh in (\\d+) days?, (\\d+) hours?\\.$/i, (match, d, h) => "您已达到每周配额限制，将在 " + d + " 天 " + h + " 小时后完全刷新");
                    } else if (/^You have hit your weekly limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your weekly limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\.$/i, (match, h, m) => "您已达到每周配额限制，将在 " + h + " 小时 " + m + " 分钟后完全刷新");
                    } else if (/^You have hit your weekly limit, it will fully refresh in (\\d+) days?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your weekly limit, it will fully refresh in (\\d+) days?\\.$/i, (match, d) => "您已达到每周配额限制，将在 " + d + " 天后完全刷新");
                    } else if (/^You have hit your weekly limit, it will fully refresh in (\\d+) hours?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your weekly limit, it will fully refresh in (\\d+) hours?\\.$/i, (match, h) => "您已达到每周配额限制，将在 " + h + " 小时后完全刷新");
                    } else if (/^You have hit your weekly limit, it will fully refresh in (\\d+) minutes?\\.$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^You have hit your weekly limit, it will fully refresh in (\\d+) minutes?\\.$/i, (match, m) => "您已达到每周配额限制，将在 " + m + " 分钟后完全刷新");
                    } else if (/^You have hit your weekly limit, it will fully refresh in less than a minute\\.$/i.test(valNorm)) {
                        newVal = "您已达到每周配额限制，将在不到 1 分钟后完全刷新";
                    }
                } else if (/^Error ID:\\s*(.+)$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^Error ID:\\s*(.+)$/i, (match, id) => "错误 ID: " + id);
                } else if (/^Models within this group:\\s*(.+)$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^Models within this group:\\s*(.+)$/i, (match, models) => "此组内的模型: " + models);
                } else if (/^Executor is not currently running \\(error ID:\\s*(.+)\\)$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^Executor is not currently running \\(error ID:\\s*(.+)\\)$/i, (match, id) => "执行器当前未运行 (错误 ID: " + id + ")");
                } else if (valNorm.endsWith(')') && /^(?:Match (?:case|whole word)|Use regular expression|(?:Previous|Next) match|Close) \\(/i.test(valNorm)) {
                    if (/^Match case \\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Match case \\((.+)\\)$/i, (m, k) => "区分大小写 (" + k + ")");
                    } else if (/^Match whole word \\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Match whole word \\((.+)\\)$/i, (m, k) => "全字匹配 (" + k + ")");
                    } else if (/^Use regular expression \\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Use regular expression \\((.+)\\)$/i, (m, k) => "使用正则表达式 (" + k + ")");
                    } else if (/^Previous match \\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Previous match \\((.+)\\)$/i, (m, k) => "上一个匹配项 (" + k + ")");
                    } else if (/^Next match \\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Next match \\((.+)\\)$/i, (m, k) => "下一个匹配项 (" + k + ")");
                    } else if (/^Close \\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Close \\((.+)\\)$/i, (m, k) => "关闭 (" + k + ")");
                    }
                } else if (/^Learn more about (.+)$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^Learn more about (.+)$/i, (match, p) => {
                        let translatedPreset = p;
                        const pLower = p.toLowerCase().trim();
                        if (pLower === 'default') translatedPreset = "默认";
                        else if (pLower === 'full machine') translatedPreset = "全机访问";
                        else if (pLower === 'turbo mode') translatedPreset = "极速模式";
                        else if (pLower === 'custom') translatedPreset = "自定义";
                        else if (pLower === 'inherit global') translatedPreset = "继承全局";
                        else if (map.has(norm(p))) translatedPreset = map.get(norm(p));
                        else if (lowerMap.has(pLower)) translatedPreset = lowerMap.get(pLower);
                        return "了解更多关于 " + translatedPreset + " 的信息";
                    });
                } else if (/^\\d+\\s+(?:tools?|active|archived|tasks?|files?|subagents?|questions?)\\b/i.test(valNorm)) {
                    if (/^(\\d+) tools? enabled$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+) tools? enabled$/i, (match, num) => num + " 个工具已启用");
                    } else if (/^(\\d+) active conversations?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+) active conversations?$/i, (match, num) => num + " 个活跃会话");
                    } else if (/^(\\d+) archived conversations?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+) archived conversations?$/i, (match, num) => num + " 个已归档会话");
                    } else if (/^(\\d+) tasks? running$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+) tasks? running$/i, (match, num) => num + " 个任务正在运行");
                    } else if (/^(\\d+) files? changed$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+) files? changed$/i, (match, num) => num + " 个文件已更改");
                    } else if (/^(\\d+)\\s+subagents?\\s+(running|blocked|completed|failed)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+)\\s+subagents?\\s+(running|blocked|completed|failed)$/i, (match, num, state) => {
                            const stateLower = state.toLowerCase();
                            let stateStr = "";
                            if (stateLower === "running") stateStr = "正在运行";
                            else if (stateLower === "blocked") stateStr = "已阻塞";
                            else if (stateLower === "completed") stateStr = "已完成";
                            else if (stateLower === "failed") stateStr = "已失败";
                            return num + " 个子智能体" + stateStr;
                        });
                    } else if (/^(\\d+)\\s+questions?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^(\\d+)\\s+questions?$/i, (match, num) => num + " 个问题");
                    }
                } else if (/^(?:Show (?:\\d+)|See all \\(\\d+\\)|Send all \\(\\d+\\)|Available AI Credits:|Send feedback as\\s+|Media\\s*\\(|Updated\\s+|Individual quota reached\\.|Mark\\s+|Version\\s+|Asking\\s+\\d+|View\\s+\\d+\\s+side|Asked\\s+\\d+)/i.test(valNorm)) {
                    if (/^Show (\\d+) more(\\.\\.\\.|…)?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Show (\\d+) more(\\.\\.\\.|…)?$/i, (match, num) => "显示另外 " + num + " 个...");
                    } else if (/^Show (\\d+) breakdowns?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Show (\\d+) breakdowns?$/i, (match, num) => "显示 " + num + " 项明细");
                    } else if (/^See all \\((\\d+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^See all \\((\\d+)\\)$/i, (match, num) => "显示全部 (" + num + ")");
                    } else if (/^Send all \\((\\d+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Send all \\((\\d+)\\)$/i, (match, num) => "全部发送 (" + num + ")");
                    } else if (/^Available AI Credits: (\\d+)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Available AI Credits: (\\d+)$/i, (match, num) => "可用 AI 额度: " + num);
                    } else if (/^Send feedback as\\s+(.+)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Send feedback as\\s+(.+)$/i, (match, email) => "发送反馈身份为 " + email);
                    } else if (/^Media\\s*\\((.+)\\)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Media\\s*\\((.+)\\)$/i, (match, timeStr) => {
                            let t = timeStr.replace(/Today/i, '今天').replace(/Yesterday/i, '昨天');
                            return "媒体 (" + t + ")";
                        });
                    } else if (/^Updated\\s+(.+)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Updated\\s+(.+)$/i, (match, rest) => "更新于 " + rest);
                    } else if (/^Individual quota reached\\. Please upgrade your subscription to increase your limits\\. Resets in (.+?)\\.?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Individual quota reached\\. Please upgrade your subscription to increase your limits\\. Resets in (.+?)\\.?$/i, (match, t) => "个人配额已达上限. 请升级订阅以提高限额. 将于 " + t + " 后重置");
                    } else if (/^Mark\\s+(\\d+)\\s+conversations?\\s+as\\s+read$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Mark\\s+(\\d+)\\s+conversations?\\s+as\\s+read$/i, (match, num) => "将 " + num + " 个会话标记为已读");
                    } else if (/^Mark\\s+(\\d+)\\s+conversations?\\s+as\\s+unread$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Mark\\s+(\\d+)\\s+conversations?\\s+as\\s+unread$/i, (match, num) => "将 " + num + " 个会话标记为未读");
                    } else if (/^Mark\\s+all\\s+(?:conversations?\\s+)?as\\s+read$/i.test(valNorm)) {
                        newVal = "将所有会话标记为已读";
                    } else if (/^Mark\\s+all\\s+(?:conversations?\\s+)?as\\s+unread$/i.test(valNorm)) {
                        newVal = "将所有会话标记为未读";
                    } else if (/^Version\\s+([\\d\\.]+)$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Version\\s+([\\d\\.]+)$/i, (match, v) => "版本 " + v);
                    } else if (/^Asking\\s+(\\d+)\\s+questions?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Asking\\s+(\\d+)\\s+questions?$/i, (match, num) => "正在询问 " + num + " 个问题");
                    } else if (/^View\\s+(\\d+)\\s+side\\s+questions?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^View\\s+(\\d+)\\s+side\\s+questions?$/i, (match, num) => "查看 " + num + " 个侧边提问");
                    } else if (/^Asked\\s+(\\d+)\\s+questions?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Asked\\s+(\\d+)\\s+questions?$/i, (match, num) => "已询问 " + num + " 个问题");
                    }
                } else if (/^(?:This will (?:permanently delete|archive)|Permanently delete |Are you sure you want to delete )|(?:within it[.。]?)$/i.test(valNorm)) {
                    if (/^This will permanently delete (\\d+) active (?:conversations?|chats?)(?: and (\\d+) archived (?:conversations?|chats?))? within it\\.?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^This will permanently delete (\\d+) active (?:conversations?|chats?)(?: and (\\d+) archived (?:conversations?|chats?))? within it\\.?$/i, (match, active, archived) => {
                            if (archived) {
                                return "这将永久删除 " + active + " 个活跃会话及 " + archived + " 个已归档会话";
                            }
                            return "这将永久删除 " + active + " 个活跃会话";
                        });
                    } else if (/^This will permanently delete (\\d+) archived (?:conversations?|chats?)\\s+within it\\.?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^This will permanently delete (\\d+) archived (?:conversations?|chats?)\\s+within it\\.?$/i, (match, archived) => "这将永久删除 " + archived + " 个已归档会话");
                    } else if (/^This will archive (\\d+) active (?:conversations?|chats?)(?: and (\\d+) archived (?:conversations?|chats?))? within it\\.?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^This will archive (\\d+) active (?:conversations?|chats?)(?: and (\\d+) archived (?:conversations?|chats?))? within it\\.?$/i, (match, active, archived) => {
                            if (archived) {
                                return "这将归档其中的 " + active + " 个活跃会话及 " + archived + " 个已归档会话";
                            }
                            return "这将归档其中的 " + active + " 个活跃会话";
                        });
                    } else if (/^This will archive (\\d+)\\s*(?:active )?(?:conversations?|chats?|会话s?|个会话)(?: within it)?\\.?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^This will archive (\\d+)\\s*(?:active )?(?:conversations?|chats?|会话s?|个会话)(?: within it)?\\.?$/i, (match, count) => "这将归档其中的 " + count + " 个会话");
                    } else if (/^(?:active (?:conversations?|chats?)|个活跃会话)\\s+within it[.。]?$/i.test(valNorm)) {
                        newVal = " 个活跃会话";
                    } else if (/^(?:archived (?:conversations?|chats?)|个已归档会话)\\s+within it[.。]?$/i.test(valNorm)) {
                        newVal = " 个已归档会话";
                    } else if (/^(?:conversations?|chats?|会话s?|个会话)\\s+within it[.。]?$/i.test(valNorm)) {
                        newVal = " 个会话";
                    } else if (/^within it[.。]?$/i.test(valNorm)) {
                        const parentText = node && node.parentElement ? (getBoundedTextContent(node.parentElement, 16, 300) || '') : '';
                        if (/(?:This will permanently delete|这将永久删除|This will archive|这将归档)/i.test(parentText)) {
                            newVal = '';
                        }
                    } else if (/^This will archive$/i.test(valNorm)) {
                        newVal = "这将归档其中的 ";
                    } else if (/^Are you sure you want to delete (?:the |this )?(project|workspace|项目|工作区) (.+?)\\??$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Are you sure you want to delete (?:the |this )?(project|workspace|项目|工作区) (.+?)\\??$/i, (match, scope, name) => {
                            const scopeLabel = /^(?:workspace|工作区)$/i.test(scope) ? "工作区" : "项目";
                            return "您确定要删除" + scopeLabel + " " + name + " 吗？";
                        });
                    } else if (/^Permanently delete (.+?) including (\\d+) active conversations? and (\\d+) archived conversations?\\.?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^Permanently delete (.+?) including (\\d+) active conversations? and (\\d+) archived conversations?\\.?$/i, (match, name, active, archived) => "永久删除 " + name + "，包含 " + active + " 个活跃会话及 " + archived + " 个已归档会话");
                    } else if (/^This will permanently delete (.+?) including (\\d+) active conversations? and (\\d+) archived conversations?(?:\\. This action cannot be undone\\.)?$/i.test(valNorm)) {
                        newVal = valNorm.replace(/^This will permanently delete (.+?) including (\\d+) active conversations? and (\\d+) archived conversations?(?:\\. This action cannot be undone\\.)?$/i, (match, name, active, archived) => "这将永久删除 " + name + "，包含 " + active + " 个活跃会话及 " + archived + " 个已归档会话，此操作无法撤销");
                    }
                } else if (/^(.+?): context deadline exceeded$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^(.+?): context deadline exceeded$/i, (match, prefix) => {
                        return prefix + ": 请求超时 (context deadline exceeded)";
                    });
                } else if (/^(.+?): i\\/o timeout$/i.test(valNorm)) {
                    newVal = valNorm.replace(/^(.+?): i\\/o timeout$/i, (match, prefix) => {
                        return prefix + ": I/O 超时 (i/o timeout)";
                    });
                } else if (/[a-zA-Z]{2,}/.test(valNorm)) {
                    if (valNorm.length > 21 && valNorm.length <= 2048 && valNorm.includes(' ') && !unmatchedLongStrings.has(valNorm) && longScannedValues.get(node) !== originalVal && /[A-Za-z][ -~]{19,}/.test(valNorm)) {
                        longScannedValues.set(node, originalVal);
                        const beforeLong = newVal;
                        const toks = valNorm.match(LONG_TOKEN_RE);
                        let candIndices = null;
                        if (toks) {
                            const seenTok = new Set();
                            for (let ti = 0; ti < toks.length; ti++) {
                                const tk = toks[ti];
                                if (seenTok.has(tk)) continue;
                                seenTok.add(tk);
                                const bucket = longEntriesByToken.get(tk);
                                if (bucket) {
                                    if (!candIndices) candIndices = [];
                                    for (let bi = 0; bi < bucket.length; bi++) candIndices.push(bucket[bi]);
                                }
                            }
                        }
                        if (longEntriesFallback.length > 0) {
                            if (!candIndices) candIndices = longEntriesFallback.slice();
                            else for (let fi = 0; fi < longEntriesFallback.length; fi++) candIndices.push(longEntriesFallback[fi]);
                        }
                        if (candIndices && candIndices.length > 0) {
                            if (candIndices.length > 1) candIndices.sort((a, b) => a - b);
                            let prevIdx = -1;
                            for (let ci = 0; ci < candIndices.length; ci++) {
                                const idx = candIndices[ci];
                                if (idx === prevIdx) continue;
                                prevIdx = idx;
                                const [key, translated] = longEntries[idx];
                                if (key.length < valNorm.length && valNorm.includes(key)) {
                                    const candidateVal = (!newVal.includes(key) && newVal.includes('…')) ? newVal.replace(/…/g, '...') : newVal;
                                    newVal = replaceLongDictionaryEntry(candidateVal, key, translated);
                                }
                            }
                        }
                        if (newVal === beforeLong) {
                            if (unmatchedLongStrings.size >= 2000) {
                                const oldest = unmatchedLongStrings.values().next().value;
                                if (oldest !== undefined) unmatchedLongStrings.delete(oldest);
                            }
                            unmatchedLongStrings.add(valNorm);
                        }
                    }

                    if (/(?:5-hour|weekly)\\s+limit/i.test(newVal)) {
                        newVal = newVal.replace(/Your 5-hour limit will refresh in (\\d+) days?, (\\d+) hours?\\./gi, (match, d, h) => {
                            return "您的 5 小时配额将在 " + d + " 天 " + h + " 小时后刷新";
                        });
                        newVal = newVal.replace(/Your 5-hour limit will refresh in (\\d+) hours?, (\\d+) minutes?\\./gi, (match, h, m) => {
                            return "您的 5 小时配额将在 " + h + " 小时 " + m + " 分钟后刷新";
                        });
                        newVal = newVal.replace(/Your 5-hour limit will refresh in (\\d+) days?\\./gi, (match, d) => {
                            return "您的 5 小时配额将在 " + d + " 天后刷新";
                        });
                        newVal = newVal.replace(/Your 5-hour limit will refresh in (\\d+) hours?\\./gi, (match, h) => {
                            return "您的 5 小时配额将在 " + h + " 小时后刷新";
                        });
                        newVal = newVal.replace(/Your 5-hour limit will refresh in (\\d+) minutes?\\./gi, (match, m) => {
                            return "您的 5 小时配额将在 " + m + " 分钟后刷新";
                        });
                        newVal = newVal.replace(/You have hit your 5-hour limit, it will refresh in (\\d+) days?, (\\d+) hours?\\. If on a supported paid plan, you can use AI credits in the interim\\./gi, (match, d, h) => {
                            return "您已达到 5 小时配额限制，将在 " + d + " 天 " + h + " 小时后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.";
                        });
                        newVal = newVal.replace(/You have hit your 5-hour limit, it will refresh in (\\d+) hours?, (\\d+) minutes?\\. If on a supported paid plan, you can use AI credits in the interim\\./gi, (match, h, m) => {
                            return "您已达到 5 小时配额限制，将在 " + h + " 小时 " + m + " 分钟后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.";
                        });
                        newVal = newVal.replace(/You have hit your 5-hour limit, it will refresh in (\\d+) days?\\. If on a supported paid plan, you can use AI credits in the interim\\./gi, (match, d) => {
                            return "您已达到 5 小时配额限制，将在 " + d + " 天后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.";
                        });
                        newVal = newVal.replace(/You have hit your 5-hour limit, it will refresh in (\\d+) hours?\\. If on a supported paid plan, you can use AI credits in the interim\\./gi, (match, h) => {
                            return "您已达到 5 小时配额限制，将在 " + h + " 小时后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.";
                        });
                        newVal = newVal.replace(/You have hit your 5-hour limit, it will refresh in (\\d+) minutes?\\. If on a supported paid plan, you can use AI credits in the interim\\./gi, (match, m) => {
                            return "您已达到 5 小时配额限制，将在 " + m + " 分钟后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.";
                        });
                        newVal = newVal.replace(/You have used some of your weekly limit, it will fully refresh in (\\d+) days?, (\\d+) hours?\\./gi, (match, d, h) => {
                            return "您已使用部分每周配额，将在 " + d + " 天 " + h + " 小时后完全刷新";
                        });
                        newVal = newVal.replace(/You have used some of your weekly limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\./gi, (match, h, m) => {
                            return "您已使用部分每周配额，将在 " + h + " 小时 " + m + " 分钟后完全刷新";
                        });
                        newVal = newVal.replace(/You have used some of your weekly limit, it will fully refresh in (\\d+) days?\\./gi, (match, d) => {
                            return "您已使用部分每周配额，将在 " + d + " 天后完全刷新";
                        });
                        newVal = newVal.replace(/You have used some of your weekly limit, it will fully refresh in (\\d+) hours?\\./gi, (match, h) => {
                            return "您已使用部分每周配额，将在 " + h + " 小时后完全刷新";
                        });
                        newVal = newVal.replace(/You have used some of your weekly limit, it will fully refresh in (\\d+) minutes?\\./gi, (match, m) => {
                            return "您已使用部分每周配额，将在 " + m + " 分钟后完全刷新";
                        });
                        newVal = newVal.replace(/You have hit your weekly limit, it will fully refresh in (\\d+) days?, (\\d+) hours?\\./gi, (match, d, h) => {
                            return "您已达到每周配额限制，将在 " + d + " 天 " + h + " 小时后完全刷新";
                        });
                        newVal = newVal.replace(/You have hit your weekly limit, it will fully refresh in (\\d+) hours?, (\\d+) minutes?\\./gi, (match, h, m) => {
                            return "您已达到每周配额限制，将在 " + h + " 小时 " + m + " 分钟后完全刷新";
                        });
                        newVal = newVal.replace(/You have hit your weekly limit, it will fully refresh in (\\d+) days?\\./gi, (match, d) => {
                            return "您已达到每周配额限制，将在 " + d + " 天后完全刷新";
                        });
                        newVal = newVal.replace(/You have hit your weekly limit, it will fully refresh in (\\d+) hours?\\./gi, (match, h) => {
                            return "您已达到每周配额限制，将在 " + h + " 小时后完全刷新";
                        });
                        newVal = newVal.replace(/You have hit your weekly limit, it will fully refresh in (\\d+) minutes?\\./gi, (match, m) => {
                            return "您已达到每周配额限制，将在 " + m + " 分钟后完全刷新";
                        });
                        newVal = newVal.replace(/You have used some of your weekly limit, it will fully refresh in less than a minute\\./gi, "您已使用部分每周配额，将在不到 1 分钟后完全刷新");
                        newVal = newVal.replace(/You have hit your weekly limit, it will fully refresh in less than a minute\\./gi, "您已达到每周配额限制，将在不到 1 分钟后完全刷新");
                        newVal = newVal.replace(/Your 5-hour limit will refresh in less than a minute\\./gi, "您的 5 小时配额将在不到 1 分钟后刷新");
                        newVal = newVal.replace(/You have hit your 5-hour limit, it will refresh in less than a minute\\. If on a supported paid plan, you can use AI credits in the interim\\./gi, "您已达到 5 小时配额限制，将在不到 1 分钟后刷新. 如果使用的是受支持的付费计划，您可以在此期间使用 AI 额度.");
                    }
                    if (newVal.includes('(')) {
                        newVal = newVal.replace(/Match case \\((.+)\\)/gi, (m, k) => "区分大小写 (" + k + ")");
                        newVal = newVal.replace(/Match whole word \\((.+)\\)/gi, (m, k) => "全字匹配 (" + k + ")");
                        newVal = newVal.replace(/Use regular expression \\((.+)\\)/gi, (m, k) => "使用正则表达式 (" + k + ")");
                        newVal = newVal.replace(/Previous match \\((.+)\\)/gi, (m, k) => "上一个匹配项 (" + k + ")");
                        newVal = newVal.replace(/Next match \\((.+)\\)/gi, (m, k) => "下一个匹配项 (" + k + ")");
                        newVal = newVal.replace(/Close \\((.+)\\)/gi, (m, k) => "关闭 (" + k + ")");
                    }
                }
                if (hasRecommended) {
                    newVal = '（推荐）' + newVal;
                }
                if (newVal !== originalVal) {
                    const leadingMatch = originalVal.match(/^\\s+/);
                    const trailingMatch = originalVal.match(/\\s+$/);
                    if (leadingMatch && !newVal.startsWith(leadingMatch[0])) {
                        newVal = leadingMatch[0] + newVal;
                    }
                    if (trailingMatch && !newVal.endsWith(trailingMatch[0])) {
                        newVal = newVal + trailingMatch[0];
                    }
                    if (newVal !== originalVal) {
                        translatedValues.set(node, newVal);
                        node.nodeValue = newVal;
                        return;
                    }
                }
                if (parentEl && parentEl.childNodes.length === 1) {
                    translatedValues.set(node, originalVal);
                }
            }
        } catch (e) {}
    }

    const observer = new MutationObserver(mutations => {
        try {
            let hasStructuralChange = false;
            for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                if (m.type === 'childList' && ((m.addedNodes && m.addedNodes.length > 0) || (m.removedNodes && m.removedNodes.length > 0))) {
                    hasStructuralChange = true;
                    break;
                }
            }
            if (hasStructuralChange) {
                domMutationEpoch++;
            }
            const visitedElements = new WeakSet();
            let seenAttrTargets = null;
            for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                if (m.type === 'childList') {
                    for (const n of m.addedNodes) translateNode(n, false, visitedElements);
                } else if (m.type === 'characterData') {
                    translateNode(m.target, false, visitedElements);
                } else if (m.type === 'attributes') {
                    const attrName = m.attributeName || null;
                    if (m.target) {
                        if (!seenAttrTargets) seenAttrTargets = new Map();
                        let seenAttrs = seenAttrTargets.get(m.target);
                        if (!seenAttrs) {
                            seenAttrs = new Set();
                            seenAttrTargets.set(m.target, seenAttrs);
                        }
                        const dedupKey = attrName || '*';
                        if (seenAttrs.has('*') || seenAttrs.has(dedupKey)) continue;
                        seenAttrs.add(dedupKey);
                        translateElementAttributes(m.target, attrName);
                    }
                }
            }
        } catch (e) {}
    });

    const obsOpts = {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['placeholder', 'aria-placeholder', 'data-placeholder', 'title', 'aria-label', 'data-tooltip']
    };

    let engineStarted = false;
    const startEngine = () => {
        const target = document.body || document.documentElement;
        if (!target || engineStarted) return;

        engineStarted = true;
        try {
            inInitialTreeWalk = true;
            try {
                translateNode(target);
            } finally {
                inInitialTreeWalk = false;
            }
            observer.observe(target, obsOpts);
        } catch (e) {}
        try {
            enableDomContextMenuOverride(0);
        } catch (e) {}
        try {
            installSettingsSearchCnAssist();
        } catch (e) {}
    };

    const CONTEXT_MENU_EXACT_MAP = {
        "Rename": "重命名",
        "Rename Group": "重命名分组",
        "Rename This Conversation": "重命名此对话",
        "Mark Unread": "标为未读",
        "Mark Read": "标为已读",
        "Mark All as Read": "全部标为已读",
        "Mark This Conversation as Read": "将此对话标为已读",
        "Mark This Conversation as Unread": "将此对话标为未读",
        "Resolve": "标记已处理",
        "Return to Inbox": "放回收件箱",
        "Copy": "复制",
        "Fork": "分叉对话",
        "Fork Conversation": "分叉对话",
        "Split": "分屏",
        "Share": "分享",
        "Archive": "归档",
        "Archive This Conversation": "归档此对话",
        "Restore": "还原",
        "Delete": "删除",
        "Delete Permanently": "永久删除",
        "Delete Group": "删除分组",
        "Delete Handler": "删除处理程序",
        "Delete Hook": "删除 Hook",
        "Stop": "停止",
        "Pin": "置顶",
        "Unpin": "取消置顶",
        "Pin This Conversation": "置顶此对话",
        "Unpin This Conversation": "取消置顶此对话",
        "Pin Entire Workspace": "置顶整个工作区",
        "Pin Entire Project": "置顶整个项目",
        "Unpin Workspace": "取消置顶工作区",
        "Unpin Project": "取消置顶项目",
        "View Debug": "查看调试信息",
        "Telemetry": "遥测数据",
        "Hide from Sidebar": "从侧边栏隐藏",
        "Conversation Name": "对话名称",
        "Conversation ID": "对话 ID",
        "Project Name": "项目名称",
        "Workspace Name": "工作区名称",
        "Worktree Name": "工作树名称",
        "Copy Conversation Markdown": "复制对话 Markdown",
        "Split Right": "向右分屏",
        "Split Down": "向下分屏",
        "Replace with New": "替换为新对话",
        "Replace With New": "替换为新对话",
        "Remove from Split": "移出分屏",
        "Remove From Split": "移出分屏",
        "Copy Path": "复制路径",
        "Copy Relative Path": "复制相对路径",
        "Copy File Path": "复制文件路径",
        "Copy File Name": "复制文件名称",
        "Copy Config File Path": "复制配置文件路径",
        "Copy debug info": "复制调试信息",
        "Copy Link Address": "复制链接地址",
        "Copy Image Address": "复制图片地址",
        "Open Link in New Tab": "在新标签页中打开链接",
        "Open Link in External Browser": "在外部浏览器中打开链接",
        "Open Image in New Tab": "在新标签页中打开图片",
        "Open in Side Panel": "在侧边栏打开",
        "Open in Side Panel (Default)": "在侧边栏打开（默认）",
        "Open in New Tab": "在新标签页中打开",
        "Open in New Window": "在新窗口中打开",
        "Open in Tab": "在标签页中打开",
        "Open in Cider": "在 Cider 中打开",
        "Open in Code Search": "在代码搜索中打开",
        "Side Panel": "侧边栏",
        "Side Panel (Default)": "侧边栏（默认）",
        "New Tab": "新标签页",
        "New Tab (Default)": "新标签页（默认）",
        "External Browser (Default)": "外部浏览器（默认）",
        "Comment": "评论",
        "Comment on Selection": "评论选中内容",
        "Quote": "引用",
        "Quote Selection": "引用选中内容",
        "Side Question Selection": "侧边追问选中内容",
        "Add to Chat": "添加到对话",
        "Add to Chat/Quote": "添加到对话/引用",
        "Reply": "回复",
        "Reply in Thread": "在讨论串中回复",
        "Copy Image": "复制图片",
        "Save Image": "保存图片",
        "Copy Video": "复制视频",
        "Save Video": "保存视频",
        "Cut": "剪切",
        "Paste": "粘贴",
        "Paste as Plain Text": "粘贴为纯文本",
        "Select All": "全选",
        "Close": "关闭",
        "Close (Esc)": "关闭 (Esc)",
        "Close Tab": "关闭标签页",
        "Close Other Tabs": "关闭其他标签页",
        "Close Tabs to the Left": "关闭左侧标签页",
        "Close Tabs to the Right": "关闭右侧标签页",
        "Pin Tab": "固定标签页",
        "Unpin Tab": "取消固定标签页",
        "Keep Open": "保持打开",
        "Back": "后退",
        "Forward": "前进",
        "Reload": "重新加载",
        "Open in External Browser": "在外部浏览器中打开",
        "Open in Built-in Browser": "在内置浏览器中打开",
        "Open in Browser": "在浏览器中打开",
        "Open in": "打开方式",
        "Open In": "打开方式",
        "Link Settings": "链接设置",
        "Show in folder": "在文件夹中显示",
        "Show in File Explorer": "在文件资源管理器中显示",
        "Reveal in Finder": "在 Finder 中显示",
        "Show in File Manager": "在文件管理器中显示",
        "Fork in Current Workspace": "在当前工作区中分叉",
        "Fork in Shared Workspace": "在共享工作区中分叉",
        "Fork in New Workspace": "在新工作区中分叉",
        "Move to Group": "移动到分组",
        "Move to New Group": "移动到新分组",
        "New Group": "新建分组",
        "Remove from Group": "从分组中移除",
        "Sort By": "排序方式",
        "Last Updated": "最近更新",
        "Last Prompt": "最近提问",
        "Custom Order": "自定义排序",
        "Manual Order": "手动排序",
        "Move Up": "上移",
        "Move Down": "下移",
        "Built-in Browser (Default)": "内置浏览器（默认）",
        "External Browser": "外部浏览器",
        "Settings": "设置",
        "Project Settings": "项目设置",
        "Open project settings": "打开项目设置",
        "Open Preferences": "打开偏好设置",
        "Copy Message": "复制消息",
        "Undo to Here": "撤回至此处",
        "Copy Link": "复制链接",
        "Reopen Closed Tab": "重新打开关闭的标签页",
        "Move Conversation Up": "向上移动对话",
        "Move Conversation Down": "向下移动对话",
        "Background Commands": "后台命令",
        "Background Tasks": "后台任务",
        "Send Message": "发送消息",
        "Queue Message": "加入队列发送",
        "Send Immediately": "立即发送",
        "Split Terminal": "拆分终端",
        "Kill Terminal": "终止终端",
        "Edit": "编辑",
        "Edit Shortcut": "编辑快捷键",
        "Add Shortcut": "添加快捷键",
        "Remove Shortcut": "移除快捷键",
        "Reset to Default": "恢复默认",
        "New Conversation": "新建对话",
        "New Project": "新建项目",
        "New Workspace": "新建工作区",
        "Search Conversations": "搜索对话",
        "Find in Pane": "在面板中查找",
        "Find References": "查找引用",
        "Zoom In": "放大",
        "Zoom Out": "缩小",
        "Reset Zoom": "重置缩放",
        "Zoom in (+)": "放大 (+)",
        "Zoom out (-)": "缩小 (-)",
        "Allow": "允许",
        "Block": "阻止",
        "Configure": "配置",
        "Connect": "连接",
        "Disconnect": "断开连接",
        "Dismiss": "忽略",
        "Hide": "隐藏",
        "Inspect": "检查元素",
        "Inspect Element": "检查元素"
    };

    function translateContextMenuLabel(label, id) {
        if (typeof label !== 'string' || !label) return label;
        const itemId = String(id || '');
        if (/^group-(?!new$|remove$)/i.test(itemId)) return label;
        const trimmed = norm(label);
        if (!trimmed) return label;
        if (CONTEXT_MENU_EXACT_MAP[trimmed]) return CONTEXT_MENU_EXACT_MAP[trimmed];
        let m = trimmed.match(/^Pin Entire (.+)$/i);
        if (m) {
            const noun = /^workspace$/i.test(m[1]) ? '工作区' : /^project$/i.test(m[1]) ? '项目' : m[1];
            return '置顶整个' + noun;
        }
        m = trimmed.match(/^Unpin (.+)$/i);
        if (m) {
            const noun = /^workspace$/i.test(m[1]) ? '工作区' : /^project$/i.test(m[1]) ? '项目' : m[1];
            return '取消置顶' + noun;
        }
        m = trimmed.match(/^Move to Group:\\s*(.+)$/i);
        if (m) return '移动到分组: ' + m[1];
        m = trimmed.match(/^(.+?)\\s*\\(Default\\)$/i);
        if (m && CONTEXT_MENU_EXACT_MAP[m[1].trim()]) {
            return CONTEXT_MENU_EXACT_MAP[m[1].trim()] + '（默认）';
        }
        return label;
    }

    // 0 = not in menu, 1 = in translatable menu, 2 = protected custom conversation-group menu item
    function inspectContextMenuNode(node) {
        if (!node) return 0;
        const startEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (!startEl) return 0;
        const cacheKey = getCacheEpochKey();
        const cached = menuContextCache.get(startEl);
        if (cached && cached.key === cacheKey) return cached.state;

        let curr = startEl;
        let inMenu = false;
        let itemTestId = '';
        for (let depth = 0; curr && depth < 6; depth++) {
            const role = curr.getAttribute ? curr.getAttribute('role') : null;
            const tid = curr.getAttribute ? (curr.getAttribute('data-testid') || '') : '';
            if (tid && !itemTestId) itemTestId = tid;
            if (role === 'menu' || role === 'menuitem' || role === 'menuitemradio' || role === 'menuitemcheckbox') {
                inMenu = true;
                break;
            }
            curr = curr.parentElement;
        }
        const state = !inMenu
            ? 0
            : ((itemTestId && /^conversation-group-(?!s-|new$|remove$|create$)/i.test(itemTestId)) ? 2 : 1);
        menuContextCache.set(startEl, { key: cacheKey, state });
        return state;
    }

    function isProtectedContextMenuUserItem(node) {
        return inspectContextMenuNode(node) === 2;
    }

    function getContextMenuDomTranslation(node, valNorm) {
        if (!node || !valNorm) return null;
        if (inspectContextMenuNode(node) !== 1) return null;
        const translated = translateContextMenuLabel(valNorm, '');
        return translated !== valNorm ? translated : null;
    }

    function translateContextMenuItems(items) {
        if (!Array.isArray(items)) return items;
        return items.map(item => {
            if (!item || typeof item !== 'object') return item;
            const next = Object.assign({}, item);
            if (typeof next.label === 'string') {
                next.label = translateContextMenuLabel(next.label, next.id);
            }
            if (Array.isArray(next.submenu)) {
                next.submenu = translateContextMenuItems(next.submenu);
            }
            if (Array.isArray(next.items)) {
                next.items = translateContextMenuItems(next.items);
            }
            return next;
        });
    }

    // 免改 app.asar 将 Antigravity 内置右键菜单切至官方网页 DOM 渲染模式（带图标、子菜单与主题自适应），
    // 使全应用所有右键菜单均可被汉化引擎实时翻译；并在原型层拦截 FeatureRegistry.prototype.get，
    // 防止 Mendel 实验开关异步加载后重建 new Doa() 实例时把 useNativeMenu 重置回 true；销毁时完整还原。
    let patchedFeatureRegistry = null;
    let patchedRegistryProto = null;
    let origProtoGet = null;
    let origFeatureRegistryGet = null;
    let patchedProviderFiber = null;
    let mutatedCmsEntries = [];
    let clonedCmsMap = new WeakMap();
    let cmsRetryTimer = null;

    function findFeatureRegistryFromRoot() {
        try {
            const rootEl = document.getElementById('root');
            if (!rootEl) return null;
            const rk = Object.keys(rootEl).find(k => k.startsWith('__reactContainer$'));
            if (!rk || !rootEl[rk]) return null;
            const queue = [rootEl[rk]];
            const seen = new Set();
            for (let qi = 0; qi < queue.length && seen.size < 4000; qi++) {
                const f = queue[qi];
                if (!f || seen.has(f)) continue;
                seen.add(f);
                const val = f.memoizedProps && f.memoizedProps.value;
                if (val && typeof val === 'object' && typeof val.get === 'function') {
                    try {
                        const cms = val.get('contextMenuSystem');
                        if (cms && typeof cms === 'object' && 'useNativeMenu' in cms) {
                            return { reg: val, providerFiber: f };
                        }
                    } catch (e) {}
                }
                if (f.child) queue.push(f.child);
                if (f.sibling) queue.push(f.sibling);
            }
        } catch (e) {}
        return null;
    }

    function triggerFeatureProviderRefresh(providerFiber) {
        try {
            const host = providerFiber && providerFiber.return;
            if (!host || typeof host.type !== 'function') return false;
            const src = Function.prototype.toString.call(host.type);
            if (!src.includes('customFlagOverrides') || !src.includes('onDidChange')) return false;
            for (let h = host.memoizedState, steps = 0; h && steps < 24; h = h.next, steps++) {
                if (
                    typeof h.memoizedState === 'number' &&
                    Number.isInteger(h.memoizedState) &&
                    h.memoizedState >= 0 &&
                    h.memoizedState < 100000 &&
                    h.queue &&
                    typeof h.queue.dispatch === 'function'
                ) {
                    h.queue.dispatch(y => (typeof y === 'number' ? y + 1 : 1));
                    return true;
                }
            }
        } catch (e) {}
        return false;
    }

    function refreshMountedContextMenuWrappers() {
        try {
            const rootEl = document.getElementById('root');
            if (!rootEl) return 0;
            const rk = Object.keys(rootEl).find(k => k.startsWith('__reactContainer$'));
            if (!rk || !rootEl[rk]) return 0;
            const queue = [rootEl[rk]];
            const seen = new Set();
            const fnMatchCache = new WeakMap();
            let refreshed = 0;
            for (let qi = 0; qi < queue.length && seen.size < 80000; qi++) {
                const f = queue[qi];
                if (!f || seen.has(f)) continue;
                seen.add(f);
                if (typeof f.type === 'function') {
                    let isWrapperFn = fnMatchCache.get(f.type);
                    if (isWrapperFn === undefined) {
                        const src = Function.prototype.toString.call(f.type);
                        isWrapperFn = src.includes('contextMenuSystem') && src.includes('useNativeMenu');
                        fnMatchCache.set(f.type, isWrapperFn);
                    }
                    if (isWrapperFn && !(f.memoizedProps && f.memoizedProps.nativeOnly)) {
                        let prev2Bool = false;
                        let prev1Bool = false;
                        for (let h = f.memoizedState, steps = 0; h && steps < 24; h = h.next, steps++) {
                            const hasDispatch = Boolean(h.queue && typeof h.queue.dispatch === 'function');
                            const isBool = typeof h.memoizedState === 'boolean' && hasDispatch;
                            const isEmptyArr = Array.isArray(h.memoizedState) && h.memoizedState.length === 0 && hasDispatch;
                            if (prev2Bool && prev1Bool && isEmptyArr) {
                                try {
                                    h.queue.dispatch([]);
                                    refreshed++;
                                } catch (e) {}
                                break;
                            }
                            prev2Bool = prev1Bool;
                            prev1Bool = isBool;
                        }
                    }
                }
                if (f.child) queue.push(f.child);
                if (f.sibling) queue.push(f.sibling);
            }
            return refreshed;
        } catch (e) {}
        return 0;
    }

    function wrapContextMenuResult(res) {
        if (!res || typeof res !== 'object' || res.useNativeMenu === false) return res;
        let cached = clonedCmsMap.get(res);
        if (!cached) {
            cached = Object.assign({}, res, { useNativeMenu: false });
            clonedCmsMap.set(res, cached);
        }
        return cached;
    }

    function enableDomContextMenuOverride(attempt = 0) {
        if (patchedFeatureRegistry || patchedRegistryProto) return true;
        if (isSwarmBoardDocument()) return false;
        const found = findFeatureRegistryFromRoot();
        if (!found || !found.reg) {
            if (attempt < 15) {
                clearTimeout(cmsRetryTimer);
                cmsRetryTimer = setTimeout(() => enableDomContextMenuOverride(attempt + 1), 350);
            }
            return false;
        }
        try {
            const { reg, providerFiber } = found;
            const cms = reg.get('contextMenuSystem');
            if (!cms || typeof cms !== 'object') return false;
            patchedFeatureRegistry = reg;
            patchedProviderFiber = providerFiber;

            const proto = Object.getPrototypeOf(reg);
            if (proto && proto !== Object.prototype && typeof proto.get === 'function') {
                // 类实例（如 Doa）：直接在原型层拦截 get，彻底免疫 Mendel flags 异步重载后新建 Doa 实例
                patchedRegistryProto = proto;
                origProtoGet = proto.get;
                proto.get = function(key) {
                    const res = origProtoGet.apply(this, arguments);
                    if (key === 'contextMenuSystem' && res && typeof res === 'object') {
                        return wrapContextMenuResult(res);
                    }
                    return res;
                };
            } else {
                origFeatureRegistryGet = reg.get;
                reg.get = function(key) {
                    const res = origFeatureRegistryGet.apply(this, arguments);
                    if (key === 'contextMenuSystem' && res && typeof res === 'object') {
                        if (res.useNativeMenu !== false) {
                            try {
                                mutatedCmsEntries.push([res, res.useNativeMenu]);
                                res.useNativeMenu = false;
                            } catch (e) {
                                return wrapContextMenuResult(res);
                            }
                        }
                    }
                    return res;
                };
            }

            if (cms.useNativeMenu !== false) {
                try {
                    mutatedCmsEntries.push([cms, cms.useNativeMenu]);
                    cms.useNativeMenu = false;
                } catch (e) {}
            }

            const refreshedViaProvider = triggerFeatureProviderRefresh(providerFiber);
            if (!refreshedViaProvider) {
                refreshMountedContextMenuWrappers();
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    function restoreNativeContextMenuOverride() {
        clearTimeout(cmsRetryTimer);
        cmsRetryTimer = null;
        if (!patchedFeatureRegistry && !patchedRegistryProto) return;
        try {
            const liveFound = findFeatureRegistryFromRoot();
            const providerFiber = (liveFound && liveFound.providerFiber) || patchedProviderFiber;
            if (patchedRegistryProto && typeof origProtoGet === 'function') {
                patchedRegistryProto.get = origProtoGet;
            }
            if (patchedFeatureRegistry && typeof origFeatureRegistryGet === 'function') {
                patchedFeatureRegistry.get = origFeatureRegistryGet;
            }
            for (const [cmsObj, origVal] of mutatedCmsEntries) {
                try { cmsObj.useNativeMenu = origVal; } catch (e) {}
            }
            mutatedCmsEntries = [];
            clonedCmsMap = new WeakMap();
            patchedRegistryProto = null;
            origProtoGet = null;
            patchedFeatureRegistry = null;
            origFeatureRegistryGet = null;
            patchedProviderFiber = null;
            const refreshedViaProvider = triggerFeatureProviderRefresh(providerFiber);
            if (!refreshedViaProvider) {
                refreshMountedContextMenuWrappers();
            }
        } catch (e) {}
    }

    if (typeof globalThis.__agCnLocalizationDestroy === 'function') {
        try { globalThis.__agCnLocalizationDestroy(); } catch (e) {}
    }

    globalThis.__agTranslateContextMenuItems = translateContextMenuItems;

    let engineDestroyed = false;
    const origAttachShadow = Element.prototype.attachShadow;
    const patchedAttachShadow = function() {
        const sr = origAttachShadow.apply(this, arguments);
        if (engineDestroyed) return sr;
        try {
            if (!this.hasAttribute || (!this.hasAttribute(SKIP_TRANSLATION_ATTR) && !this.hasAttribute('data-kupa-own'))) {
                observer.observe(sr, obsOpts);
            }
        } catch(e) {}
        return sr;
    };
    Element.prototype.attachShadow = patchedAttachShadow;

    // 设置页中文搜索联想（Settings Search 中文→英文检索词映射与浮层，零 React DOM 篡改，销毁时完整回收）
    const SETTINGS_CN_STYLE_ID = 'kupa-settings-cn-suggest-style';
    const SETTINGS_CN_POP_ID = 'kupa-settings-cn-suggest-pop';
    const SETTINGS_CN_ENTRIES = [
        ['模型配额与用量', '智能体 › 用量', 'quota', '用量 配额 额度 限流 5小时 每周 余额 重置 储备 套餐 credits usage plan'],
        ['模型与编排器设置', '智能体 › 模型', 'models', '模型 编排器 规划器 执行器 planner executor orchestrator helium neon carbon hydrogen'],
        ['Gemini API 密钥', '智能体 › 模型 › API 密钥', 'gemini api key', '个人密钥 byok ai studio key api 密钥'],
        ['权限与自动执行', '智能体 › 权限', 'permissions', '审批 终端 自动执行 安全 预设 turbo allow deny 放行 mcp 只读'],
        ['工作区信任与受限模式', '智能体 › 权限', 'workspace trust', '工作区 信任 受限模式 文件夹 安全 restricted trusted folder'],
        ['终端命令自动执行', '智能体 › 权限', 'terminal command auto execution', '命令行 自动运行 shell pwsh powershell'],
        ['目录外文件访问策略', '智能体 › 权限', 'outside of folders', '文件访问 沙箱 越界 路径 权限'],
        ['网络访问规则与允许站点', '智能体 › 权限', 'network access rules', '白名单 网站 联网 approved sites'],
        ['语音听写与语音模式', '偏好设置 › 语音', 'voice', '麦克风 听写 音量 说话 语言 实时语音 speech microphone dictation volume live'],
        ['外观、主题预设与壁纸', '偏好设置 › 外观', 'theme', '深色 浅色 暗黑 颜色 皮肤 外观 预设 壁纸 主页壁纸 聊天壁纸 强对比度 dark light mode color preset wallpaper contrast'],
        ['字体、对话宽度与界面缩放', '偏好设置 › 外观', 'font', '字号 缩放 zoom 宽度 界面大小 appearance width'],
        ['快捷键与按键绑定', '偏好设置 › 快捷键', 'shortcuts', '热键 键盘 绑定 keybindings hotkeys keyboard'],
        ['通知与提示音', '偏好设置 › 通知', 'notifications', '声音 铃声 提醒 弹窗 sound chime alerts'],
        ['通用、工作区与桌面控制', '偏好设置 › 通用', 'general', '工作区 项目 桌面 防休眠 菜单栏 更新 workspace desktop sleep menu bar'],
        ['浏览器、下载与浏览数据', '智能体 › 浏览器', 'browser', '默认浏览器 链接 下载 历史 cookie chrome links downloads history'],
        ['实验室与实验性功能', '偏好设置 › 通用 › 实验室', 'experimental', '实验 labs 测试特性 beta'],
        ['凭据与网络密钥', '系统 › 凭据', 'credentials', '密钥 代理 证书 secrets network secrets'],
        ['环境变量', '系统 › 凭据 › 环境变量', 'environment variables', 'env 变量 密钥'],
        ['自定义扩展（技能/规则/MCP/Hooks/插件）', '插件与定制', 'customizations', '技能 规则 钩子 插件 智能体 skills rules mcp hooks plugins agents'],
        ['账号、登录与隐私遥测', '系统 › 账号', 'account', '登录 退出 邮箱 隐私 遥测 套餐 sign in out privacy telemetry plan'],
        ['提供反馈与问题上报', '系统 › 提供反馈', 'feedback', '报错 反馈 缺陷 bug report'],
    ];
    let ssCnInstalled = false;
    let ssCnPopEl = null;
    let ssCnActiveInput = null;
    let ssCnMatches = [];
    let ssCnActiveIdx = 0;
    let ssCnDictCache = null;

    function isSettingsSearchInput(el) {
        if (!el || el.nodeType !== 1 || el.tagName !== 'INPUT') return false;
        const tid = el.getAttribute('data-testid') || '';
        if (tid === 'settings-search-input') return true;
        if (el.getAttribute('data-settings-search') === 'true') return true;
        const aria = (el.getAttribute('aria-label') || '').toLowerCase();
        return aria === 'search settings' || aria === '搜索设置';
    }

    function getDictCnSearchEntries() {
        if (ssCnDictCache) return ssCnDictCache;
        const list = [];
        const seenEn = new Set();
        for (const [en, zh] of map.entries()) {
            if (!en || !zh || en.length < 3 || en.length > 42) continue;
            if (!/[\\u4e00-\\u9fff]/.test(zh) || /[.?!。？！]/.test(zh)) continue;
            const enLow = en.toLowerCase();
            if (seenEn.has(enLow)) continue;
            seenEn.add(enLow);
            list.push([zh, '设置词条', en, zh.toLowerCase() + ' ' + enLow]);
        }
        ssCnDictCache = list;
        return list;
    }

    function matchSettingsCnSuggestions(rawQuery) {
        const q = String(rawQuery || '').trim();
        if (!q || !/[\\u4e00-\\u9fff]/.test(q)) return [];
        const tokens = q.toLowerCase().split(/\\s+/).filter(Boolean);
        if (tokens.length === 0) return [];
        const scored = [];
        const seenQuery = new Set();
        const scorePool = (pool, baseBoost) => {
            for (let i = 0; i < pool.length; i++) {
                const item = pool[i];
                const titleLow = item[0].toLowerCase();
                const catLow = item[1].toLowerCase();
                const enLow = item[2].toLowerCase();
                const aliasLow = (item[3] || '').toLowerCase();
                let score = 0;
                let ok = true;
                for (let t = 0; t < tokens.length; t++) {
                    const tk = tokens[t];
                    if (titleLow.startsWith(tk)) score += 6;
                    else if (titleLow.includes(tk)) score += 4;
                    else if (catLow.includes(tk)) score += 3;
                    else if (aliasLow.includes(tk)) score += 2;
                    else if (enLow.includes(tk)) score += 1;
                    else { ok = false; break; }
                }
                if (ok && score > 0 && !seenQuery.has(enLow)) {
                    seenQuery.add(enLow);
                    scored.push({ title: item[0], category: item[1], enQuery: item[2], score: score + baseBoost });
                }
            }
        };
        scorePool(SETTINGS_CN_ENTRIES, 10);
        if (scored.length < 8) {
            scorePool(getDictCnSearchEntries(), 0);
        }
        scored.sort((a, b) => b.score - a.score || a.enQuery.length - b.enQuery.length);
        return scored.slice(0, 8);
    }

    function ensureSettingsCnStyle() {
        if (document.getElementById(SETTINGS_CN_STYLE_ID)) return;
        const st = document.createElement('style');
        st.id = SETTINGS_CN_STYLE_ID;
        st.textContent = [
            '#' + SETTINGS_CN_POP_ID + '{position:fixed;z-index:2147482200;display:none;flex-direction:column;gap:2px;padding:4px;border-radius:9px;background:var(--popover,var(--card,#18191f));color:var(--popover-foreground,var(--foreground,#f4f4f6));border:1px solid var(--border,rgba(128,128,128,0.28));box-shadow:0 10px 28px rgba(0,0,0,0.28);font-family:var(--font-sans,system-ui,-apple-system,sans-serif);font-size:12px;max-height:288px;overflow-y:auto;box-sizing:border-box;}',
            '#' + SETTINGS_CN_POP_ID + '.open{display:flex;}',
            '.kupa-ss-head{padding:3px 8px 4px;font-size:11px;color:var(--muted-foreground,#8b8d97);display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border,rgba(128,128,128,0.16));margin-bottom:2px;}',
            '.kupa-ss-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;text-align:left;cursor:pointer;font:inherit;box-sizing:border-box;}',
            '.kupa-ss-item:hover,.kupa-ss-item.on{background:var(--accent,rgba(128,128,128,0.18));}',
            '.kupa-ss-left{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto;}',
            '.kupa-ss-title{font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
            '.kupa-ss-cat{font-size:10.5px;color:var(--muted-foreground,#8b8d97);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
            '.kupa-ss-en{flex:none;font-family:var(--font-mono,ui-monospace,monospace);font-size:10.5px;padding:1px 6px;border-radius:4px;background:var(--muted,rgba(128,128,128,0.16));color:var(--muted-foreground,#a1a3ad);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        ].join('');
        (document.head || document.documentElement).appendChild(st);
    }

    function ensureSettingsCnPopover() {
        if (ssCnPopEl && ssCnPopEl.isConnected) return ssCnPopEl;
        ensureSettingsCnStyle();
        const el = document.createElement('div');
        el.id = SETTINGS_CN_POP_ID;
        el.setAttribute('data-kupa-own', '1');
        el.setAttribute('data-ag-localization-skip', 'true');
        el.setAttribute('role', 'listbox');
        el.setAttribute('aria-label', '中文设置搜索联想');
        el.addEventListener('mousedown', (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('[data-kupa-ss-idx]') : null;
            if (!btn) return;
            e.preventDefault();
            const idx = Number(btn.getAttribute('data-kupa-ss-idx'));
            if (Number.isInteger(idx) && ssCnMatches[idx]) {
                applySettingsCnSuggestion(ssCnMatches[idx]);
            }
        });
        el.addEventListener('mousemove', (e) => {
            const btn = e.target && e.target.closest ? e.target.closest('[data-kupa-ss-idx]') : null;
            if (!btn) return;
            const idx = Number(btn.getAttribute('data-kupa-ss-idx'));
            if (Number.isInteger(idx) && idx !== ssCnActiveIdx) {
                ssCnActiveIdx = idx;
                syncSettingsCnActiveClass();
            }
        });
        (document.body || document.documentElement).appendChild(el);
        ssCnPopEl = el;
        return el;
    }

    function hideSettingsCnPopover() {
        ssCnMatches = [];
        ssCnActiveIdx = 0;
        if (ssCnPopEl) ssCnPopEl.classList.remove('open');
    }

    function syncSettingsCnActiveClass() {
        if (!ssCnPopEl) return;
        const rows = ssCnPopEl.querySelectorAll('[data-kupa-ss-idx]');
        for (let i = 0; i < rows.length; i++) {
            const isOn = i === ssCnActiveIdx;
            rows[i].classList.toggle('on', isOn);
            rows[i].setAttribute('aria-selected', isOn ? 'true' : 'false');
        }
    }

    function positionSettingsCnPopover() {
        if (!ssCnPopEl || !ssCnActiveInput || !ssCnActiveInput.isConnected || ssCnMatches.length === 0) return;
        try {
            const rect = ssCnActiveInput.getBoundingClientRect();
            const w = Math.max(240, Math.min(380, Math.round(rect.width)));
            const left = Math.max(8, Math.min(Math.round(rect.left), (window.innerWidth || 800) - w - 8));
            const top = Math.max(8, Math.round(rect.bottom + 6));
            ssCnPopEl.style.left = left + 'px';
            ssCnPopEl.style.top = top + 'px';
            ssCnPopEl.style.width = w + 'px';
        } catch (e) {}
    }

    function applySettingsCnSuggestion(item) {
        if (!item || !ssCnActiveInput || !ssCnActiveInput.isConnected) return;
        const input = ssCnActiveInput;
        hideSettingsCnPopover();
        try {
            const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            if (desc && typeof desc.set === 'function') {
                desc.set.call(input, item.enQuery);
            } else {
                input.value = item.enQuery;
            }
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        } catch (e) {}
    }

    function renderSettingsCnPopover(input) {
        if (engineDestroyed || !isSettingsSearchInput(input)) {
            hideSettingsCnPopover();
            return;
        }
        ssCnActiveInput = input;
        const matches = matchSettingsCnSuggestions(input.value);
        if (matches.length === 0) {
            hideSettingsCnPopover();
            return;
        }
        ssCnMatches = matches;
        ssCnActiveIdx = 0;
        const pop = ensureSettingsCnPopover();
        pop.textContent = '';
        const head = document.createElement('div');
        head.className = 'kupa-ss-head';
        const hL = document.createElement('span');
        hL.textContent = '中文设置联想';
        const hR = document.createElement('span');
        hR.textContent = '↑↓ 选择 · 回车直达';
        head.appendChild(hL);
        head.appendChild(hR);
        pop.appendChild(head);
        for (let i = 0; i < matches.length; i++) {
            const m = matches[i];
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'kupa-ss-item' + (i === 0 ? ' on' : '');
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
            btn.setAttribute('data-kupa-ss-idx', String(i));
            const left = document.createElement('span');
            left.className = 'kupa-ss-left';
            const title = document.createElement('span');
            title.className = 'kupa-ss-title';
            title.textContent = m.title;
            const cat = document.createElement('span');
            cat.className = 'kupa-ss-cat';
            cat.textContent = m.category;
            left.appendChild(title);
            left.appendChild(cat);
            const en = document.createElement('span');
            en.className = 'kupa-ss-en';
            en.textContent = m.enQuery;
            btn.appendChild(left);
            btn.appendChild(en);
            pop.appendChild(btn);
        }
        pop.classList.add('open');
        positionSettingsCnPopover();
    }

    const onSettingsCnInput = (e) => {
        if (engineDestroyed) return;
        const t = e && e.target;
        if (isSettingsSearchInput(t)) renderSettingsCnPopover(t);
    };

    const onSettingsCnFocusIn = (e) => {
        if (engineDestroyed) return;
        const t = e && e.target;
        if (isSettingsSearchInput(t)) renderSettingsCnPopover(t);
    };

    const onSettingsCnFocusOut = (e) => {
        if (engineDestroyed) return;
        const t = e && e.target;
        if (t && t === ssCnActiveInput) {
            setTimeout(() => {
                if (engineDestroyed) return;
                if (document.activeElement !== ssCnActiveInput) hideSettingsCnPopover();
            }, 120);
        }
    };

    const onSettingsCnKeyDown = (e) => {
        if (engineDestroyed || !e || e.isComposing) return;
        if (!ssCnActiveInput || e.target !== ssCnActiveInput || ssCnMatches.length === 0) return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            ssCnActiveIdx = (ssCnActiveIdx + 1) % ssCnMatches.length;
            syncSettingsCnActiveClass();
            return;
        }
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            ssCnActiveIdx = (ssCnActiveIdx - 1 + ssCnMatches.length) % ssCnMatches.length;
            syncSettingsCnActiveClass();
            return;
        }
        if (e.key === 'Enter') {
            const pick = ssCnMatches[ssCnActiveIdx];
            if (pick) {
                e.preventDefault();
                e.stopPropagation();
                applySettingsCnSuggestion(pick);
            }
            return;
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            hideSettingsCnPopover();
        }
    };

    const onSettingsCnReposition = () => {
        if (!engineDestroyed && ssCnMatches.length > 0) positionSettingsCnPopover();
    };

    function installSettingsSearchCnAssist() {
        if (ssCnInstalled || engineDestroyed) return;
        ssCnInstalled = true;
        document.addEventListener('input', onSettingsCnInput, true);
        document.addEventListener('focusin', onSettingsCnFocusIn, true);
        document.addEventListener('focusout', onSettingsCnFocusOut, true);
        document.addEventListener('keydown', onSettingsCnKeyDown, true);
        window.addEventListener('resize', onSettingsCnReposition);
        window.addEventListener('scroll', onSettingsCnReposition, true);
    }

    function destroySettingsSearchCnAssist() {
        if (ssCnInstalled) {
            ssCnInstalled = false;
            try { document.removeEventListener('input', onSettingsCnInput, true); } catch (e) {}
            try { document.removeEventListener('focusin', onSettingsCnFocusIn, true); } catch (e) {}
            try { document.removeEventListener('focusout', onSettingsCnFocusOut, true); } catch (e) {}
            try { document.removeEventListener('keydown', onSettingsCnKeyDown, true); } catch (e) {}
            try { window.removeEventListener('resize', onSettingsCnReposition); } catch (e) {}
            try { window.removeEventListener('scroll', onSettingsCnReposition, true); } catch (e) {}
        }
        hideSettingsCnPopover();
        ssCnActiveInput = null;
        try {
            if (ssCnPopEl) ssCnPopEl.remove();
            ssCnPopEl = null;
            const st = document.getElementById(SETTINGS_CN_STYLE_ID);
            if (st) st.remove();
        } catch (e) {}
    }

    const destroySelf = () => {
        engineDestroyed = true;
        try { destroySettingsSearchCnAssist(); } catch (e) {}
        try { restoreNativeContextMenuOverride(); } catch (e) {}
        try { observer.disconnect(); } catch (e) {}
        try { document.removeEventListener('DOMContentLoaded', startEngine); } catch (e) {}
        try { window.removeEventListener('load', startEngine); } catch (e) {}
        try {
            if (Element.prototype.attachShadow === patchedAttachShadow) {
                Element.prototype.attachShadow = origAttachShadow;
            }
        } catch (e) {}
        try {
            if (globalThis.__agTranslateContextMenuItems === translateContextMenuItems) {
                delete globalThis.__agTranslateContextMenuItems;
            }
        } catch (e) {}
        try {
            if (globalThis.__agCnLocalizationDestroy === destroySelf) {
                delete globalThis.__agCnLocalizationDestroy;
            }
        } catch (e) {}
        engineStarted = false;
    };
    globalThis.__agCnLocalizationDestroy = destroySelf;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startEngine);
    } else {
        startEngine();
    }
    window.addEventListener('load', startEngine);
})();
${SIGNATURE_END}`;

    const compactSource = jsSource
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('//'))
        .join('\n');

    return compactSource.replace("DICT_PLACEHOLDER", () => dictJson);
}

module.exports = {
    generateJs,
    loadDictionary,
    normalizeText,
};

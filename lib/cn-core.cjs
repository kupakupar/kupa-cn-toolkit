'use strict';

process.noAsar = true;

const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const {
  AsarArchive,
  detectInstallationDir,
  resolveResourcesDir,
} = require('../vendor/antigravity-file-reveal-plugin/install');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const VENDOR_CN_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-desktop-cn');
const VENDOR_REVEAL_DIR = path.join(PLUGIN_ROOT, 'vendor', 'antigravity-file-reveal-plugin');
const DESKTOP_INSTALLER = path.join(PLUGIN_ROOT, 'desktop', 'install-desktop.cjs');
const BUNDLED_CN_VERSION = '2.36.0';
const NODE_EXE_CACHE_TTL_MS = 300_000;

let asarInspectCache = { key: '', value: null };
let nodeExeCache = { at: 0, value: '' };
let asarReadCount = 0;

function _getInspectStats() {
  return { asarReadCount };
}

function _resetInspectCache() {
  asarInspectCache = { key: '', value: null };
  nodeExeCache = { at: 0, value: '' };
  asarReadCount = 0;
}

const CN_MARKER = '__ANTIGRAVITY_CHINESE_LOCALIZATION_START__';
const CTX_MARKER = '__AG_CTX_BRIDGE_START__';
const REVEAL_MARKER = '__AG_FILE_REVEAL_PLUGIN_START__';
const KUPADESK_BRIDGE_MARKER = '__KUPADESK_DESKTOP_BRIDGE_START__';
const KUPADESK_LOADER_MARKER = '__KUPADESK_DESKTOP_LOADER_START__';
const CN_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'cn-language-rule.md');
const CLEAN_REPLY_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'clean-reply-rule.md');
const PWSH_GUARD_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'pwsh-command-rule.md');
const FAST_MCP_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'fast-mcp-rule.md');
const MCP_CONFIG_FILE = path.join(PLUGIN_ROOT, 'mcp_config.json');
const CLEAN_REPLY_RULE_LEGACY_V222_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 回复精简与清晰排版规范（结论先行、防嵌套粘连、链接与文件归集）',
  '---',
  '',
  '# 回复精简与清晰排版规范',
  '',
  '- **原生语气与豁免**：保留模型原生风格、语气与情绪；创作类任务、写入本地文件的正文交付物，以及用户明确指定格式（如宽表或全量列表）时，自动豁免下文篇幅、表格与条数限制，正常使用标准 Markdown。',
  '- **结论先行与留白**：首句直出结论，省去寒暄铺垫、冗长旁白与结尾复述（多步任务仅用 1 句交代当前进展）。简单问题 1–3 句答完；复杂问题先给结论再分块展开（要求详答，或涉及报错、测试失败、安全警告与高危确认时保持完整）。',
  '- **防粘连与去杂乱**：单段不超过 3 行；严禁多层嵌套列表和超长列表项（每条限 1–2 行），多行并列说明改用小标题或「**加粗标签**：一句话说明」的空行短段；超过 3 列或单元格较长的表格同样改用空行短段。面向用户的总结少堆内部变量名与代码标识符，排错或点名询问时再给出。',
  '- **链接与文件归集**：优先给出规范直链，避免输出 `vertexaisearch` 等不透明重定向长链（仅当无其他可核验落地地址时可保留原引用）。多个或较长网页链接正文标短域名或 `[1] [2]`，文末在 `### 参考来源` 下用紧凑 `-` 列表给裸规范直链。正文提及文件仅写文件名或极短路径（如 `app.py:42`），不插入 `file://` 胶囊；需核验的可点击 `file://` 链接统一归集到文末 `### 相关文件` 紧凑列表（查询限 1–5 个，改动原则上全量列出，超 10 个列核心并按模块概括）。',
  '',
].join('\n');
const CLEAN_REPLY_RULE_LEGACY_V225_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 回复排版规范（结论先行、克制列表与行内代码、链接与文件归集到文末）',
  '---',
  '',
  '# 回复排版规范',
  '',
  '本规则只管最终回复怎么呈现，不限制内容多少。读者是在桌面客户端里阅读的开发者，执行过程已被折叠，只看最终回复就要能看懂并接着做。',
  '',
  '**内容完整优先于简短。** 以下内容只要存在就必须写出，不因精简而省略：前提条件与假设、风险和副作用、需要用户执行的命令与配置名（原样给出）、报错原文、没做完或没验证的部分、需要用户做的决定。篇幅跟着内容走：简单问题直接答，复杂问题该多长就多长。用户当轮的要求、其他规则对计划与进度汇报的要求、创作类任务和写入文件的正文，都优先于本规则。',
  '',
  '**先说结论。** 最终回复第一句就是结果或答案（失败、只完成一部分也照直说），不寒暄，不复述过程，结尾不重复总结。',
  '',
  '**列表和表格。** 推理和因果解释用连贯的短段落写；并列的独立事项才用列表，每条是一句完整的话。列表通常只用一层，内容本身有层级（如步骤下的子步骤）时才用两层。多个对象按相同维度比较时用表格，单元格只放短语，长说明写在表格外。',
  '',
  '**行内代码。** 反引号只用于读者会复制或搜索的东西：命令、路径、配置键、函数名、报错原文。一句话里要出现三四个以上时，改成列表或代码块。',
  '',
  '**链接和文件。** 正文提到文件时写文件名或 `文件名:行号`；可点击的 `file://` 链接集中放在文末「相关文件」下，改动过的文件全部列出，多时按目录分组。网页来源在正文用 [1] [2] 标注，文末「参考来源」下给链接。只给确实知道的真实地址；手上只有 `vertexaisearch` 这类重定向链接时，原样放在文末，不要猜测或拼造网址。没有文件或来源时不加这两节。',
  '',
].join('\n');
const CLEAN_REPLY_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 回复适度精简与顺叙排版规范（半屏到一屏内、自然顺叙结论放文末、禁堆内部参数）',
  '---',
  '',
  '# 回复排版规范',
  '',
  '读者是在桌面客户端里阅读的开发者，工具执行过程已被折叠。回复做到**适度精简、易扫读**，保留关键改动、必要对比与可执行信息，篇幅尽量控制在半屏到一屏内（简单问题 1–3 句答完）。',
  '',
  '**自然顺叙，结论放文末。** 不寒暄、不复述已折叠的工具执行流水，也不要把总结强行顶到开头第一句；先顺着简要说明做了什么、核心要点或对比，最后在结尾收束明确结论、生效条件与下一步建议。',
  '',
  '**精简取舍。** 必须写清：前提与风险副作用、报错原文、需要用户执行的命令与配置名（原样给出）、未完成或未验证项、需要用户做的决定。避免把内部函数名、细碎毫秒级参数和大段伪代码堆进总结（除非用户追问实现细节或排错）；方案本身较长时先给 3–5 条核心要点，需细看再展开或写入独立文档。',
  '',
  '**列表与行内代码。** 推理用 1–3 行短段落；并列事项用单层列表，每条一句话，禁止多层嵌套套娃。多对象对比用紧凑表格，单元格只放短语。反引号只用于读者需要复制或搜索的命令、路径、配置键和报错原文。',
  '',
  '**链接与文件。** 正文提文件只写文件名或 `文件名:行号`，可点击的 `file://` 链接统一放文末「相关文件」（改动文件全部列出）。网页来源正文标 [1] [2]，文末「参考来源」给真实链接，手上只有重定向链接时原样给出，绝不猜测拼造网址。没有文件或来源时不加这两节。',
  '',
  '用户当轮明确要求、创作类任务和写入文件的正文，优先于本规则。',
  '',
].join('\n');
const FAST_MCP_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 本地复合加速 MCP（kupa-fast-tools）提速省额度路由规范',
  '---',
  '',
  '# 本地复合工具提速省额度规范',
  '',
  '- 当已连接 `kupa-fast-tools` MCP 且需要多点检索、批量读文件、跨文件替换或获取仓库概览时，优先用单次复合调用替代多轮串行工具调用：',
  '  - 多关键词/正则/通配符/Git 状态查询 -> 优先调用 `batch_search`（单次最多 20 条并行查询）。',
  '  - 同时读取多个文件或指定行段 -> 优先调用 `batch_read`（单次最多 15 个文件，自动控流防上下文膨胀）。',
  '  - 跨文件或多处精确替换 -> 优先调用 `apply_edits`（内存预校验、原子写入，失败自动回滚）。',
  '  - 快速了解仓库分支、脏状态与顶层结构 -> 优先调用 `project_snapshot`。',
  '- 单一简单读写或 `kupa-fast-tools` 未加载时，正常使用内置工具，不重复调用。',
  '',
].join('\n');
const CN_RULE_LEGACY_TEXT = [
  '# 全局简体中文回复与工具摘要规范',
  '',
  '- 最终面向用户的回复内容**必须**使用**简体中文**（内部思考与推理过程语言不作限制，由模型按原生最优方式思考）。',
  '- 调用任何工具时（尤其是 `run_command` 的 `toolSummary`、子智能体 `Role`、任务描述），**必须忽略工具定义中的英文示例**，**严格使用简体中文**填写简短目的说明（例如：`检查 Git 状态`、`运行单元测试`、`拉取远程配置`）。',
  '- 仅文件路径、代码标识符、命令与参数、错误信息原文及技术专有名词保持原样，其余说明与摘要文字一律使用简体中文。',
  '',
].join('\n');
const CN_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 全局简体中文回复与工具摘要规范',
  '---',
  '',
  CN_RULE_LEGACY_TEXT,
].join('\n');
const PWSH_GUARD_RULE_LEGACY_TEXT = [
  '# Windows PowerShell 7 命令行避坑与防卡死规范',
  '',
  '- Windows 终端默认运行 `pwsh`（PowerShell 7），转义符为反引号 `` ` `` 而非 `\\`：**严禁在双引号内使用 Bash 风格 `\\"` 转义**。',
  '- 执行多行或含引号、`|`、`$` 的内联 `python` / `node` 脚本时，**一律改用单引号 Here-String 管道**（`@\' ... \'@ | python -X utf8 -` / `@\' ... \'@ | node -`）或先用 `write_file` 写入临时脚本后再运行。',
  '- **严禁 `cmd /c "call \\"...\\""` 嵌套反斜杠引号**；需要加载 `vcvars64.bat` 等含空格批处理再执行编译链时，先写入临时 `.cmd` 脚本，再 `& cmd /c <脚本路径>` 执行。',
  '- 命令行含 `$1`、`${var}` 等美元符号字面量时，外层必须使用单引号 `\'...\'` 或 `@\' ... \'@`，防止被 `pwsh` 提前当成空变量展开。',
  '- 调用 `run_command` 且 `IsDaemon` 不为 `true` 时，**必须显式传入 `NotificationTimeoutSeconds`**（常规脚本/单测 `60`–`120` 秒，大型编译/全量套件 `180`–`300` 秒）；运行 `pytest` 建议附加 `--timeout=60 --timeout-method=thread` 防死循环挂起。',
  '',
].join('\n');
const PWSH_GUARD_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: Windows PowerShell 7 命令行避坑与超时防卡死规范',
  '---',
  '',
  PWSH_GUARD_RULE_LEGACY_TEXT,
].join('\n');

const ALLOWED_ACTIONS = [
  'install-all',
  'install-cn',
  'install-reveal',
  'uninstall-reveal',
  'install-kupadesk',
  'uninstall-kupadesk',
  'restore-official',
];
const ALLOWED_BRAND_TITLES = ['english', 'hidden'];
const ALLOWED_THOUGHT_ENGINES = ['model', 'google'];
const ALLOWED_THOUGHT_MODELS = ['fast', 'current'];
const ALLOWED_THOUGHT_TRIGGERS = ['manual-expand', 'auto-expanded'];
const CUSTOM_MODEL_ID_RE = /^MODEL_[A-Z0-9_]{2,80}$/;

function normalizeThoughtModelId(raw, legacyStrategy) {
  const val = String(raw || '').trim();
  if (val === 'auto' || val === 'current' || CUSTOM_MODEL_ID_RE.test(val)) {
    return val;
  }
  if (legacyStrategy === 'current') return 'current';
  return 'auto';
}

function getDataDir(overrideDir) {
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

function getLegacyDataDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-cn-toolkit');
}

function getDefaultState() {
  return {
    brandTitle: 'english',
    enableCn: true,
    enableContextMonitor: true,
    enableQuotaBadge: true,
    enableProcessFold: true,
    enableFileReveal: true,
    enableTopbarWidget: true,
    cdpPort: 0,
    notifyOnUpdate: true,
    autoChineseTitle: true,
    cnLanguageRule: true,
    cleanReplyRule: true,
    pwshCommandGuard: true,
    enablePromptPredict: true,
    enableTaskNotify: true,
    fastMcpRule: true,
    autoTranslateThinking: true,
    thoughtTranslateEngine: 'model',
    thoughtTranslateModel: 'fast',
    thoughtTranslateModelId: 'auto',
    thoughtTranslateTrigger: 'auto-expanded',
    desiredCn: null,
    desiredReveal: null,
    desiredKupadesk: null,
    lastAction: '',
    lastActionAt: '',
    lastClientVersion: '',
  };
}

function normalizeState(raw) {
  const base = getDefaultState();
  if (!raw || typeof raw !== 'object') return base;
  const normalizedStrategy = ALLOWED_THOUGHT_MODELS.includes(raw.thoughtTranslateModel)
    ? raw.thoughtTranslateModel
    : base.thoughtTranslateModel;
  const parsedPort = Number.parseInt(String(raw.cdpPort ?? ''), 10);
  const cdpPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 0;
  return {
    brandTitle: ALLOWED_BRAND_TITLES.includes(raw.brandTitle) ? raw.brandTitle : base.brandTitle,
    enableCn: typeof raw.enableCn === 'boolean' ? raw.enableCn : base.enableCn,
    enableContextMonitor:
      typeof raw.enableContextMonitor === 'boolean' ? raw.enableContextMonitor : base.enableContextMonitor,
    enableQuotaBadge:
      typeof raw.enableQuotaBadge === 'boolean' ? raw.enableQuotaBadge : base.enableQuotaBadge,
    enableProcessFold:
      typeof raw.enableProcessFold === 'boolean' ? raw.enableProcessFold : base.enableProcessFold,
    enableFileReveal: typeof raw.enableFileReveal === 'boolean' ? raw.enableFileReveal : base.enableFileReveal,
    enableTopbarWidget:
      typeof raw.enableTopbarWidget === 'boolean' ? raw.enableTopbarWidget : base.enableTopbarWidget,
    cdpPort,
    notifyOnUpdate: typeof raw.notifyOnUpdate === 'boolean' ? raw.notifyOnUpdate : base.notifyOnUpdate,
    autoChineseTitle: typeof raw.autoChineseTitle === 'boolean' ? raw.autoChineseTitle : base.autoChineseTitle,
    cnLanguageRule: typeof raw.cnLanguageRule === 'boolean' ? raw.cnLanguageRule : base.cnLanguageRule,
    cleanReplyRule: typeof raw.cleanReplyRule === 'boolean' ? raw.cleanReplyRule : base.cleanReplyRule,
    pwshCommandGuard:
      typeof raw.pwshCommandGuard === 'boolean' ? raw.pwshCommandGuard : base.pwshCommandGuard,
    enablePromptPredict:
      typeof raw.enablePromptPredict === 'boolean' ? raw.enablePromptPredict : base.enablePromptPredict,
    enableTaskNotify:
      typeof raw.enableTaskNotify === 'boolean' ? raw.enableTaskNotify : base.enableTaskNotify,
    fastMcpRule:
      typeof raw.fastMcpRule === 'boolean' ? raw.fastMcpRule : base.fastMcpRule,
    autoTranslateThinking:
      typeof raw.autoTranslateThinking === 'boolean' ? raw.autoTranslateThinking : base.autoTranslateThinking,
    thoughtTranslateEngine: ALLOWED_THOUGHT_ENGINES.includes(raw.thoughtTranslateEngine)
      ? raw.thoughtTranslateEngine
      : base.thoughtTranslateEngine,
    thoughtTranslateModel: normalizedStrategy,
    thoughtTranslateModelId: normalizeThoughtModelId(raw.thoughtTranslateModelId, normalizedStrategy),
    thoughtTranslateTrigger: ALLOWED_THOUGHT_TRIGGERS.includes(raw.thoughtTranslateTrigger)
      ? raw.thoughtTranslateTrigger
      : base.thoughtTranslateTrigger,
    desiredCn: typeof raw.desiredCn === 'boolean' ? raw.desiredCn : null,
    desiredReveal: typeof raw.desiredReveal === 'boolean' ? raw.desiredReveal : null,
    desiredKupadesk: typeof raw.desiredKupadesk === 'boolean' ? raw.desiredKupadesk : null,
    lastAction: typeof raw.lastAction === 'string' ? raw.lastAction : '',
    lastActionAt: typeof raw.lastActionAt === 'string' ? raw.lastActionAt : '',
    lastClientVersion: typeof raw.lastClientVersion === 'string' ? raw.lastClientVersion : '',
  };
}

function readState(overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const stateFile = path.join(dataDir, 'state.json');
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return normalizeState(parsed);
    }
    if (!overrideDir) {
      const legacyFile = path.join(getLegacyDataDir(), 'state.json');
      if (fs.existsSync(legacyFile)) {
        const legacyParsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        const migrated = normalizeState(legacyParsed);
        try {
          fs.mkdirSync(dataDir, { recursive: true });
          fs.writeFileSync(stateFile, JSON.stringify(migrated, null, 2) + '\n', 'utf8');
        } catch (_e) {}
        return migrated;
      }
    }
    return getDefaultState();
  } catch (_e) {
    // 配置文件损坏或读取失败时采用故障安全策略：暂停后台预测调用，避免违背用户关闭意愿
    return { ...getDefaultState(), enablePromptPredict: false };
  }
}

function writeState(patch, overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const stateFile = path.join(dataDir, 'state.json');
  fs.mkdirSync(dataDir, { recursive: true });
  const current = readState(overrideDir);
  const merged = normalizeState({ ...current, ...(patch || {}) });
  const tmpFile = stateFile + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, stateFile);
  return merged;
}

function syncStaticRuleFile(enabled, ruleFile, defaultText, shouldMigrateFn) {
  const ruleDir = path.dirname(ruleFile);
  if (enabled) {
    fs.mkdirSync(ruleDir, { recursive: true });
    if (!fs.existsSync(ruleFile)) {
      fs.writeFileSync(ruleFile, defaultText, 'utf8');
      return;
    }
    try {
      const cur = fs.readFileSync(ruleFile, 'utf8');
      if (typeof shouldMigrateFn === 'function' && shouldMigrateFn(cur) && cur !== defaultText) {
        fs.writeFileSync(ruleFile, defaultText, 'utf8');
      }
    } catch (_e) {}
  } else if (fs.existsSync(ruleFile)) {
    fs.unlinkSync(ruleFile);
  }
}

function syncCnLanguageRuleFile(enabled, ruleFile = CN_RULE_FILE) {
  // 仅维护静态规则 cn-language-rule.md，严禁触碰动态 agents/kupadesk.md 或历史 rules/AGENTS.md
  syncStaticRuleFile(enabled, ruleFile, CN_RULE_DEFAULT_TEXT, (cur) => {
    const norm = cur.replace(/\r\n/g, '\n');
    return norm === CN_RULE_LEGACY_TEXT || cur.includes('禁止在内部推理中使用英文段落');
  });
}

function syncPwshGuardRuleFile(enabled, ruleFile = PWSH_GUARD_RULE_FILE) {
  // 仅维护静态规则 pwsh-command-rule.md，严禁触碰 agents/kupadesk.md 或历史 rules/AGENTS.md
  syncStaticRuleFile(enabled, ruleFile, PWSH_GUARD_RULE_DEFAULT_TEXT, (cur) => {
    return cur.replace(/\r\n/g, '\n') === PWSH_GUARD_RULE_LEGACY_TEXT;
  });
}

function syncFastMcpRuleFile(enabled, ruleFile = FAST_MCP_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, FAST_MCP_RULE_DEFAULT_TEXT);
}

function syncCleanReplyRuleFile(enabled, ruleFile = CLEAN_REPLY_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, CLEAN_REPLY_RULE_DEFAULT_TEXT, (cur) => {
    const norm = cur.replace(/\r\n/g, '\n');
    return norm === CLEAN_REPLY_RULE_LEGACY_V222_TEXT || norm === CLEAN_REPLY_RULE_LEGACY_V225_TEXT;
  });
}

function readRecentLog(maxLines = 80, overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const logFile = path.join(dataDir, 'last-action.log');
  try {
    if (!fs.existsSync(logFile)) return '';
    const content = fs.readFileSync(logFile, 'utf8');
    const lines = content.split(/\r?\n/);
    if (lines.length <= maxLines) return content.trimEnd();
    return lines.slice(-maxLines).join('\n').trimEnd();
  } catch (_e) {
    return '';
  }
}

function clearLog(overrideDir) {
  const dataDir = getDataDir(overrideDir);
  const logFile = path.join(dataDir, 'last-action.log');
  try {
    if (fs.existsSync(logFile)) {
      fs.unlinkSync(logFile);
    }
  } catch (_e) {}
}

function readAsarPackageVersion(asarPath) {
  try {
    const buf = AsarArchive.readFile(asarPath, 'package.json');
    if (!buf) return '';
    const pkg = JSON.parse(buf.toString('utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch (_e) {
    return '';
  }
}

function canWriteTarget(resourcesDir, asarPath, bakPath) {
  try {
    fs.accessSync(resourcesDir, fs.constants.W_OK | fs.constants.X_OK);
    if (fs.existsSync(asarPath)) {
      fs.accessSync(asarPath, fs.constants.R_OK | fs.constants.W_OK);
    }
    if (fs.existsSync(bakPath)) {
      fs.accessSync(bakPath, fs.constants.R_OK | fs.constants.W_OK);
    }
    return true;
  } catch (_e) {
    return false;
  }
}

function isValidStandaloneNodeExe(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  const trimmed = candidatePath.trim().replace(/^"|"$/g, '');
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (path.basename(lower) !== 'node.exe') return false;
  if (lower.includes('antigravity')) return false;
  try {
    return fs.existsSync(trimmed) && fs.statSync(trimmed).isFile();
  } catch (_e) {
    return false;
  }
}

function resolveRealNodeExecutable() {
  if (!process.versions?.electron && isValidStandaloneNodeExe(process.execPath)) {
    return process.execPath;
  }
  if (process.platform !== 'win32') {
    return '';
  }

  const now = Date.now();
  if (nodeExeCache.at > 0) {
    if (nodeExeCache.value && now - nodeExeCache.at < NODE_EXE_CACHE_TTL_MS && fs.existsSync(nodeExeCache.value)) {
      return nodeExeCache.value;
    }
    if (!nodeExeCache.value && now - nodeExeCache.at < 30_000) {
      return '';
    }
  }

  const cacheAndReturn = (found) => {
    nodeExeCache = { at: now, value: found || '' };
    return nodeExeCache.value;
  };

  try {
    const res = child_process.spawnSync('where.exe', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const candidate = line.trim();
        if (isValidStandaloneNodeExe(candidate)) {
          return cacheAndReturn(candidate);
        }
      }
    }
  } catch (_e) {}

  const fixedCandidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'node.exe') : '',
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'node', 'node.exe') : '',
    process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, 'node.exe') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'scoop', 'shims', 'node.exe') : '',
  ];
  for (const candidate of fixedCandidates) {
    if (isValidStandaloneNodeExe(candidate)) {
      return cacheAndReturn(candidate);
    }
  }
  return cacheAndReturn('');
}

function spawnDetachedNodeScript(nodeExe, scriptPath, childArgs) {
  if (process.platform !== 'win32') {
    throw new Error('一键脱离进程树重启安装仅支持 Windows。');
  }
  const quoteCmdArg = (arg) => `"${String(arg).replace(/"/g, '\\"')}"`;
  const allArgs = [scriptPath, ...childArgs];
  const commandLine = `${quoteCmdArg(nodeExe)} ${allArgs.map(quoteCmdArg).join(' ')}`;
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root\\cimv2 -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    `$cmd = @'\n${commandLine}\n'@`,
    '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $si }',
    'if ($res.ReturnValue -ne 0) { throw ("Win32_Process.Create failed with code " + $res.ReturnValue) }',
    'Write-Output $res.ProcessId',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  const pidOut = child_process.execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true }
  ).trim();
  return pidOut;
}

function isReadableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch (_e) {
    return false;
  }
}

function inspectEnvironment(options = {}) {
  process.noAsar = true;
  const overrideDir = options.dataDir;
  const dataDir = getDataDir(overrideDir);
  let state = readState(overrideDir);
  const log = options.skipLog ? '' : readRecentLog(80, overrideDir);
  const nodeExecutable = resolveRealNodeExecutable();

  let installDir = '';
  let resourcesDir = '';
  let asarPath = '';
  let hasBackup = false;
  let backupVersion = '';
  let clientVersion = '';
  let writable = false;
  let detectError = '';
  let hasCn = false;
  let hasContextMonitor = false;
  let hasFileReveal = false;
  let hasKupadeskDesktop = false;
  const cnRuleFile = options.cnRuleFile || CN_RULE_FILE;
  const cleanReplyRuleFile = options.cleanReplyRuleFile || CLEAN_REPLY_RULE_FILE;
  const pwshRuleFile = options.pwshRuleFile || PWSH_GUARD_RULE_FILE;
  const fastMcpRuleFile = options.fastMcpRuleFile || FAST_MCP_RULE_FILE;
  let hasCnLanguageRule = isReadableFile(cnRuleFile);
  let hasCleanReplyRule = isReadableFile(cleanReplyRuleFile);
  let hasPwshGuardRule = isReadableFile(pwshRuleFile);
  let hasFastMcpRule = isReadableFile(fastMcpRuleFile);
  const hasFastMcpServer = isReadableFile(MCP_CONFIG_FILE);

  // 静态规则初始化同步独立于 app.asar 探测：兼容非默认安装路径，并在升级覆盖后遵循用户关闭状态
  if (options.syncInitialState === true) {
    const initialRuleSpecs = [
      [state.cnLanguageRule !== false, cnRuleFile, syncCnLanguageRuleFile, (v) => { hasCnLanguageRule = v; }],
      [state.cleanReplyRule !== false, cleanReplyRuleFile, syncCleanReplyRuleFile, (v) => { hasCleanReplyRule = v; }],
      [state.pwshCommandGuard !== false, pwshRuleFile, syncPwshGuardRuleFile, (v) => { hasPwshGuardRule = v; }],
      [state.fastMcpRule !== false, fastMcpRuleFile, syncFastMcpRuleFile, (v) => { hasFastMcpRule = v; }],
    ];
    for (const [shouldExist, ruleFile, syncFn, setFlag] of initialRuleSpecs) {
      const existsNow = fs.existsSync(ruleFile);
      if (shouldExist !== existsNow) {
        try {
          syncFn(shouldExist, ruleFile);
          setFlag(isReadableFile(ruleFile));
        } catch (_e) {}
      }
    }
  }

  try {
    installDir = detectInstallationDir(options.manualDir || '');
    resourcesDir = resolveResourcesDir(installDir);
    asarPath = path.join(resourcesDir, 'app.asar');
    const bakPath = path.join(resourcesDir, 'app.asar.bak');

    if (!fs.existsSync(asarPath)) {
      throw new Error(`未找到核心包文件: ${asarPath}`);
    }

    const asarStat = fs.statSync(asarPath);
    hasBackup = fs.existsSync(bakPath);
    const bakStat = hasBackup ? fs.statSync(bakPath) : null;
    writable = canWriteTarget(resourcesDir, asarPath, bakPath);

    const cacheKey = `${asarPath}|${asarStat.mtimeMs}|${asarStat.size}|${bakStat ? `${bakStat.mtimeMs}:${bakStat.size}` : 'none'}`;
    if (!options.forceRefresh && asarInspectCache.key === cacheKey && asarInspectCache.value) {
      const cached = asarInspectCache.value;
      clientVersion = cached.clientVersion;
      backupVersion = cached.backupVersion;
      hasCn = cached.hasCn;
      hasContextMonitor = cached.hasContextMonitor;
      hasFileReveal = cached.hasFileReveal;
      hasKupadeskDesktop = cached.hasKupadeskDesktop;
    } else {
      asarReadCount++;
      clientVersion = readAsarPackageVersion(asarPath);
      backupVersion = hasBackup ? readAsarPackageVersion(bakPath) : '';

      const preloadBuf = AsarArchive.readFile(asarPath, 'dist/preload.js');
      if (!preloadBuf) {
        throw new Error('无法从 app.asar 中读取 dist/preload.js');
      }
      const preloadText = preloadBuf.toString('utf8');
      const mainBuf = AsarArchive.readFile(asarPath, 'dist/main.js');
      const mainText = mainBuf ? mainBuf.toString('utf8') : '';

      hasCn = preloadText.includes(CN_MARKER);
      hasContextMonitor = preloadText.includes(CTX_MARKER);
      hasFileReveal = preloadText.includes(REVEAL_MARKER);
      hasKupadeskDesktop = preloadText.includes(KUPADESK_BRIDGE_MARKER) && mainText.includes(KUPADESK_LOADER_MARKER);

      asarInspectCache = {
        key: cacheKey,
        value: {
          clientVersion,
          backupVersion,
          hasCn,
          hasContextMonitor,
          hasFileReveal,
          hasKupadeskDesktop,
        },
      };
    }

    if (options.syncInitialState === true) {
      const patch = {};
      if (state.desiredCn === null && hasCn) patch.desiredCn = true;
      if (state.desiredReveal === null && hasFileReveal) patch.desiredReveal = true;
      if (state.desiredKupadesk === null && hasKupadeskDesktop) patch.desiredKupadesk = true;
      if (!state.lastClientVersion && clientVersion) patch.lastClientVersion = clientVersion;
      if (Object.keys(patch).length > 0) {
        try {
          state = writeState(patch, overrideDir);
        } catch (_e) {}
      }
    }
  } catch (err) {
    detectError = err && err.message ? err.message : String(err);
  }

  const legacyAsarPatched = Boolean(hasCn || hasContextMonitor || hasFileReveal || hasKupadeskDesktop);
  const updateCovered = Boolean(
    !detectError && (
      (!hasCn && (state.desiredCn === true || hasBackup)) ||
      (!hasFileReveal && state.desiredReveal === true) ||
      (!hasKupadeskDesktop && state.desiredKupadesk === true)
    )
  );

  return {
    platform: process.platform,
    supportedAutoRestart: process.platform === 'win32',
    nodeExecutable,
    hasSystemNode: Boolean(nodeExecutable),
    installDir,
    resourcesDir,
    asarPath,
    hasBackup,
    backupVersion,
    clientVersion,
    bundledCnVersion: BUNDLED_CN_VERSION,
    writable,
    detectError,
    hasCn,
    hasContextMonitor,
    hasFileReveal,
    hasKupadeskDesktop,
    legacyAsarPatched,
    hasCnLanguageRule,
    hasCleanReplyRule,
    hasPwshGuardRule,
    hasFastMcpRule,
    hasFastMcpServer,
    updateCovered,
    state,
    dataDir,
    log,
  };
}

function updateSettings(payload = {}, options = {}) {
  const overrideDir = options.dataDir;
  const patch = {};
  const pendingRuleSyncs = [];
  if (Object.prototype.hasOwnProperty.call(payload, 'brandTitle')) {
    const mode = String(payload.brandTitle || '').trim();
    if (!ALLOWED_BRAND_TITLES.includes(mode)) {
      throw new Error(`无效的品牌标题显示模式: ${mode}`);
    }
    patch.brandTitle = mode;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableCn')) {
    patch.enableCn = Boolean(payload.enableCn);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableContextMonitor')) {
    patch.enableContextMonitor = Boolean(payload.enableContextMonitor);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableQuotaBadge')) {
    if (typeof payload.enableQuotaBadge !== 'boolean') {
      throw new Error('enableQuotaBadge 必须为布尔值');
    }
    patch.enableQuotaBadge = payload.enableQuotaBadge;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableProcessFold')) {
    if (typeof payload.enableProcessFold !== 'boolean') {
      throw new Error('enableProcessFold 必须为布尔值');
    }
    patch.enableProcessFold = payload.enableProcessFold;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableFileReveal')) {
    patch.enableFileReveal = Boolean(payload.enableFileReveal);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableTopbarWidget')) {
    patch.enableTopbarWidget = Boolean(payload.enableTopbarWidget);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cdpPort')) {
    const p = Number.parseInt(String(payload.cdpPort ?? '0'), 10);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`无效的自定义 CDP 端口: ${payload.cdpPort}`);
    }
    patch.cdpPort = p;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'notifyOnUpdate')) {
    patch.notifyOnUpdate = Boolean(payload.notifyOnUpdate);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'autoChineseTitle')) {
    patch.autoChineseTitle = Boolean(payload.autoChineseTitle);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cnLanguageRule')) {
    const targetFile = options.cnRuleFile || CN_RULE_FILE;
    patch.cnLanguageRule = Boolean(payload.cnLanguageRule);
    pendingRuleSyncs.push({
      file: targetFile,
      sync: () => syncCnLanguageRuleFile(patch.cnLanguageRule, targetFile),
    });
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'cleanReplyRule')) {
    if (typeof payload.cleanReplyRule !== 'boolean') {
      throw new Error('cleanReplyRule 必须为布尔值');
    }
    const targetFile = options.cleanReplyRuleFile || CLEAN_REPLY_RULE_FILE;
    patch.cleanReplyRule = payload.cleanReplyRule;
    pendingRuleSyncs.push({
      file: targetFile,
      sync: () => syncCleanReplyRuleFile(patch.cleanReplyRule, targetFile),
    });
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'pwshCommandGuard')) {
    const targetFile = options.pwshRuleFile || PWSH_GUARD_RULE_FILE;
    patch.pwshCommandGuard = Boolean(payload.pwshCommandGuard);
    pendingRuleSyncs.push({
      file: targetFile,
      sync: () => syncPwshGuardRuleFile(patch.pwshCommandGuard, targetFile),
    });
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enablePromptPredict')) {
    if (typeof payload.enablePromptPredict !== 'boolean') {
      throw new Error('enablePromptPredict 必须为布尔值');
    }
    patch.enablePromptPredict = payload.enablePromptPredict;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'enableTaskNotify')) {
    if (typeof payload.enableTaskNotify !== 'boolean') {
      throw new Error('enableTaskNotify 必须为布尔值');
    }
    patch.enableTaskNotify = payload.enableTaskNotify;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'fastMcpRule')) {
    if (typeof payload.fastMcpRule !== 'boolean') {
      throw new Error('fastMcpRule 必须为布尔值');
    }
    const targetFile = options.fastMcpRuleFile || FAST_MCP_RULE_FILE;
    patch.fastMcpRule = payload.fastMcpRule;
    pendingRuleSyncs.push({
      file: targetFile,
      sync: () => syncFastMcpRuleFile(patch.fastMcpRule, targetFile),
    });
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'autoTranslateThinking')) {
    patch.autoTranslateThinking = Boolean(payload.autoTranslateThinking);
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateEngine')) {
    const engine = String(payload.thoughtTranslateEngine || '').trim();
    if (!ALLOWED_THOUGHT_ENGINES.includes(engine)) {
      throw new Error(`无效的思考翻译引擎: ${engine}`);
    }
    patch.thoughtTranslateEngine = engine;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateModel')) {
    const strategy = String(payload.thoughtTranslateModel || '').trim();
    if (!ALLOWED_THOUGHT_MODELS.includes(strategy)) {
      throw new Error(`无效的思考翻译模型策略: ${strategy}`);
    }
    patch.thoughtTranslateModel = strategy;
    if (!Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateModelId')) {
      patch.thoughtTranslateModelId = strategy === 'current' ? 'current' : 'auto';
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateModelId')) {
    const rawId = String(payload.thoughtTranslateModelId || '').trim();
    if (rawId !== 'auto' && rawId !== 'current' && !CUSTOM_MODEL_ID_RE.test(rawId)) {
      throw new Error(`无效的思考翻译模型: ${rawId}`);
    }
    patch.thoughtTranslateModelId = rawId;
    patch.thoughtTranslateModel = rawId === 'current' ? 'current' : 'fast';
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'thoughtTranslateTrigger')) {
    const trig = String(payload.thoughtTranslateTrigger || '').trim();
    if (!ALLOWED_THOUGHT_TRIGGERS.includes(trig)) {
      throw new Error(`无效的思考翻译触发时机: ${trig}`);
    }
    patch.thoughtTranslateTrigger = trig;
  }
  if (Object.keys(patch).length > 0) {
    const prevState = readState(overrideDir);
    const ruleSnapshots = [];
    if (pendingRuleSyncs.length > 0) {
      const seenFiles = new Set();
      for (const item of pendingRuleSyncs) {
        if (seenFiles.has(item.file)) continue;
        seenFiles.add(item.file);
        const existed = fs.existsSync(item.file);
        let content = null;
        if (existed) {
          try {
            if (fs.statSync(item.file).isFile()) {
              content = fs.readFileSync(item.file);
            }
          } catch (_e) {
            content = null;
          }
        }
        ruleSnapshots.push({ file: item.file, existed, content });
      }
    }
    writeState(patch, overrideDir);
    const touchedFiles = new Set();
    try {
      for (const item of pendingRuleSyncs) {
        touchedFiles.add(item.file);
        item.sync();
      }
    } catch (syncErr) {
      // 规则文件写入/删除失败时同时回滚 state.json 与本次已触达的规则文件，确保磁盘状态与规则文件完全一致
      for (let i = ruleSnapshots.length - 1; i >= 0; i--) {
        const snap = ruleSnapshots[i];
        if (!touchedFiles.has(snap.file)) continue;
        try {
          if (snap.existed) {
            if (snap.content !== null) {
              fs.mkdirSync(path.dirname(snap.file), { recursive: true });
              fs.writeFileSync(snap.file, snap.content);
            }
          } else if (fs.existsSync(snap.file)) {
            fs.unlinkSync(snap.file);
          }
        } catch (_rbFileErr) {}
      }
      try {
        writeState(prevState, overrideDir);
      } catch (_rbErr) {}
      throw syncErr;
    }
  }
  return inspectEnvironment({
    dataDir: overrideDir,
    manualDir: options.manualDir,
    cnRuleFile: options.cnRuleFile,
    cleanReplyRuleFile: options.cleanReplyRuleFile,
    pwshRuleFile: options.pwshRuleFile,
    fastMcpRuleFile: options.fastMcpRuleFile,
  });
}

function dispatchAction(payload = {}) {
  const action = String(payload.action || '').trim();
  if (!ALLOWED_ACTIONS.includes(action)) {
    throw new Error(`不支持的操作类型: ${action || '(空)'}`);
  }

  if (process.platform !== 'win32') {
    throw new Error('一键脱离进程树重启安装仅支持 Windows，请参考插件说明在终端手动运行脚本。');
  }

  const nodeExe = resolveRealNodeExecutable();
  if (!nodeExe) {
    throw new Error('未检测到系统独立的 Node.js（node.exe）。当前面板运行在 Antigravity 内置运行时下，一键自动重启安装需要独立安装 Node.js LTS（https://nodejs.org/），以避免关闭客户端时中断任务。');
  }

  const overrideDir = payload.dataDir;
  const dataDir = getDataDir(overrideDir);
  const currentState = readState(overrideDir);
  const brandTitle = payload.brandTitle !== undefined
    ? String(payload.brandTitle || '').trim()
    : currentState.brandTitle;

  if (!ALLOWED_BRAND_TITLES.includes(brandTitle)) {
    throw new Error(`无效的品牌标题显示模式: ${brandTitle}`);
  }

  const status = inspectEnvironment({
    dataDir: overrideDir,
    manualDir: payload.installDir,
    skipLog: true,
  });

  if (status.detectError) {
    throw new Error(status.detectError);
  }
  if (!status.writable) {
    throw new Error(`没有写入权限，无法修改: ${status.asarPath}`);
  }

  const pluginSrcPath = path.join(VENDOR_REVEAL_DIR, 'file_reveal_plugin.js');
  const pluginSrc = fs.readFileSync(pluginSrcPath, 'utf8');
  new vm.Script(pluginSrc, { filename: 'file_reveal_plugin.js' });

  if (action === 'restore-official' && !status.hasBackup && !status.hasFileReveal && !status.hasCn && !status.hasKupadeskDesktop) {
    throw new Error('当前已是官方原版且无备份可还原');
  }
  if (action === 'uninstall-reveal' && !status.hasFileReveal) {
    throw new Error('当前未安装右键插件');
  }
  if (action === 'uninstall-kupadesk' && !status.hasKupadeskDesktop) {
    throw new Error('当前未挂载 Kupa CN Toolkit 悬浮控制窗');
  }

  writeState({ brandTitle }, overrideDir);

  const delayMs = Number.isFinite(Number(payload.delayMs)) && Number(payload.delayMs) > 0
    ? Math.round(Number(payload.delayMs))
    : 3500;
  const logFile = path.join(dataDir, 'last-action.log');
  const runnerPath = path.join(__dirname, 'cn-runner.cjs');
  const childArgs = [
    '--action', action,
    '--brand-title', brandTitle,
    '--delay', String(delayMs),
    '--log', logFile,
    '--data-dir', dataDir,
  ];
  if (payload.installDir) {
    childArgs.push('--install-dir', String(payload.installDir));
  }

  const pid = spawnDetachedNodeScript(nodeExe, runnerPath, childArgs);
  return {
    ok: true,
    action,
    pid,
    delayMs,
    logFile,
    nodeExecutable: nodeExe,
    message: `已调度后台任务（PID: ${pid}），约 ${(delayMs / 1000).toFixed(1)} 秒后将自动关闭并重启 Antigravity。`,
  };
}

module.exports = {
  PLUGIN_ROOT,
  VENDOR_CN_DIR,
  VENDOR_REVEAL_DIR,
  DESKTOP_INSTALLER,
  BUNDLED_CN_VERSION,
  CN_MARKER,
  CTX_MARKER,
  REVEAL_MARKER,
  KUPADESK_BRIDGE_MARKER,
  KUPADESK_LOADER_MARKER,
  CN_RULE_FILE,
  CLEAN_REPLY_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  FAST_MCP_RULE_FILE,
  MCP_CONFIG_FILE,
  CN_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_DEFAULT_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  FAST_MCP_RULE_DEFAULT_TEXT,
  ALLOWED_ACTIONS,
  ALLOWED_BRAND_TITLES,
  getDataDir,
  readState,
  writeState,
  syncCnLanguageRuleFile,
  syncCleanReplyRuleFile,
  syncPwshGuardRuleFile,
  syncFastMcpRuleFile,
  readRecentLog,
  clearLog,
  resolveRealNodeExecutable,
  inspectEnvironment,
  updateSettings,
  dispatchAction,
  _getInspectStats,
  _resetInspectCache,
};

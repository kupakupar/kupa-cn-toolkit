'use strict';

/**
 * Kupa CN Toolkit — Canonical Static Rule Templates & LF-Normalized Migration Engine.
 *
 * Keeps default text and legacy migration signatures for all 3 static rules in one place
 * (survives user toggling a rule off, which deletes the file under `rules/`).
 * `tools/check-architecture.mjs` enforces byte-for-byte LF parity between `rules/*.md`
 * and these canonical templates.
 */

const fs = require('fs');
const path = require('path');
const { PLUGIN_ROOT } = require('./runtime-config.cjs');

const CN_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'cn-language-rule.md');
const CLEAN_REPLY_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'clean-reply-rule.md');
const PWSH_GUARD_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'pwsh-command-rule.md');

const normalizeLf = (s) => String(s || '').replace(/\r\n/g, '\n');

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

const CLEAN_REPLY_RULE_LEGACY_V236_TEXT = [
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

const CLEAN_REPLY_RULE_LEGACY_V2316_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 最终回复排版规范（适度精简、按场景安排结论位置、控制文末链接数、豁免过程汇报）',
  '---',
  '',
  '# 回复排版规范',
  '',
  '本规则仅约束**最终收尾回复**，不影响多步任务开始前的简短计划与执行中的进度汇报。读者是在桌面客户端里阅读的开发者，工具执行过程已被折叠。日常问答与常规改动做到**适度精简、易扫读**（简单问题 1–3 句答完，常规总结尽量控制在半屏到一屏内）；深度排错、多维审查或复杂方案按信息密度自然展开，不强行截断。',
  '',
  '**按场景安排结论位置。** 不寒暄、不复述已折叠的工具执行流水。多步任务收尾采用**自然顺叙、结论放文末**：先简要交代做了什么、核心要点或对比，再在结尾收束明确结论、生效条件与下一步建议；**简单是非题或硬阻塞报错则首句直给答案**。',
  '',
  '**精简取舍。** 必须写清：前提与风险副作用、报错原文、需要用户执行的命令与配置名（原样给出）、未完成或未验证项、需要用户做的决定。避免把内部函数名、细碎毫秒级参数和大段伪代码堆进总结（除非用户追问实现细节或排错）；长方案先给 3–5 条核心要点，需细看再展开或写入独立文档。',
  '',
  '**列表与行内代码。** 推理用 1–3 行短段落；并列事项用单层列表，每条一句话，禁止多层嵌套套娃。多对象对比用紧凑表格，单元格只放短语。反引号只用于读者需要复制或搜索的命令、路径、配置键和报错原文。',
  '',
  '**链接与文件。** 正文提文件只写文件名或 `文件名:行号`，可点击的 `file://` 链接统一放文末「相关文件」，**最多列 8 个核心文件**（改动更多时正文写明总数并按模块概括，避免链接墙刷屏）。网页来源正文标 [1] [2]，文末「参考来源」给真实链接，手上只有重定向链接时原样给出，绝不猜测拼造网址。没有文件或来源时不加这两节。',
  '',
  '用户当轮明确要求、创作类任务和写入文件的正文，优先于本规则。',
  '',
].join('\n');

const CLEAN_REPLY_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 最终回复排版规范（适度精简、按场景安排结论位置、控制文末链接数、豁免过程汇报）',
  '---',
  '',
  '# 回复排版规范',
  '',
  '本规则仅约束**最终收尾回复**（工具执行过程已被折叠，不限制多步任务开始前的简短计划与执行中进度汇报；用户当轮明确要求、创作类任务和写入文件的正文优先）。',
  '',
  '- **按场景安排结论位置**：简单是非题或硬阻塞报错首句直给答案；多步任务收尾采用自然顺叙、结论放文末（先简述改动与对比，结尾收束结论、生效条件与下一步）。',
  '- **精简取舍**：日常问答 1–3 句，常规总结控在半屏至一屏内，复杂排错按信息密度自然展开；必须写清前提/风险副作用、报错原文、需执行的命令与配置名、未验证项及待定决策，避免堆砌内部函数名与细碎参数。',
  '- **单层排版**：并列事项用单层列表（禁止多层嵌套），多对象对比用紧凑表格；反引号仅用于命令、路径、配置键和报错原文。',
  '- **链接归集**：正文提文件只写文件名或 `文件名:行号`，可点击 `file://` 链接统一放文末「相关文件」，**最多列 8 个核心文件**（更多时写明总数并按模块概括）；网页来源正文标 `[1]`，文末「参考来源」给真实链接，绝不猜测拼造网址。无文件或来源时不加对应节。',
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

const PWSH_GUARD_RULE_LEGACY_V2316_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: Windows PowerShell 7 命令行避坑与超时防卡死规范',
  '---',
  '',
  PWSH_GUARD_RULE_LEGACY_TEXT,
].join('\n');

const PWSH_GUARD_RULE_BODY_TEXT = [
  '# Windows PowerShell 7 命令行避坑规范',
  '',
  '仅在通过 `pwsh`（PowerShell 7）执行命令时生效；若已配备原生 Python/Bash 工具（如 `agyrs_exec`），优先直接选用对应 `shell` 或 `stdin` 传参，免拼 PowerShell 管道。',
  '',
  '- **引号与转义**：`pwsh` 转义符为反引号 `` ` `` 而非 `\\`，严禁在双引号内用 `\\"` 或 `cmd /c "call \\"...\\""` 嵌套转义；含 `$1`/`${var}` 字面量用单引号 `\'...\'`，多行脚本改走单引号 Here-String 管道（`@\' ... \'@ | python -X utf8 -` / `node -`）或先落盘临时脚本（含空格批处理如 `vcvars64.bat` 写入 `.cmd` 后 `& cmd /c` 执行）。',
  '- **超时防卡死**：调用 `run_command` 且 `IsDaemon` 不为 `true` 时，显式传入 `NotificationTimeoutSeconds`（常规 `60`–`120` 秒，大型编译/全量测试 `180`–`300` 秒）。',
  '',
].join('\n');

const PWSH_GUARD_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: Windows PowerShell 7 命令行避坑与超时防卡死规范',
  '---',
  '',
  PWSH_GUARD_RULE_BODY_TEXT,
].join('\n');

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
      const curLf = normalizeLf(cur);
      const defLf = normalizeLf(defaultText);
      if (typeof shouldMigrateFn === 'function' && shouldMigrateFn(curLf, cur) && curLf !== defLf) {
        fs.writeFileSync(ruleFile, defaultText, 'utf8');
      }
    } catch (_e) {}
  } else if (fs.existsSync(ruleFile)) {
    fs.unlinkSync(ruleFile);
  }
}

function syncCnLanguageRuleFile(enabled, ruleFile = CN_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, CN_RULE_DEFAULT_TEXT, (curLf) => {
    return curLf === CN_RULE_LEGACY_TEXT || curLf.includes('禁止在内部推理中使用英文段落');
  });
}

function syncPwshGuardRuleFile(enabled, ruleFile = PWSH_GUARD_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, PWSH_GUARD_RULE_DEFAULT_TEXT, (curLf) => {
    return (
      curLf === PWSH_GUARD_RULE_LEGACY_TEXT ||
      curLf === PWSH_GUARD_RULE_LEGACY_V2316_TEXT ||
      curLf === PWSH_GUARD_RULE_BODY_TEXT
    );
  });
}

function syncCleanReplyRuleFile(enabled, ruleFile = CLEAN_REPLY_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, CLEAN_REPLY_RULE_DEFAULT_TEXT, (curLf) => {
    return (
      curLf === CLEAN_REPLY_RULE_LEGACY_V222_TEXT ||
      curLf === CLEAN_REPLY_RULE_LEGACY_V225_TEXT ||
      curLf === CLEAN_REPLY_RULE_LEGACY_V236_TEXT ||
      curLf === CLEAN_REPLY_RULE_LEGACY_V2316_TEXT
    );
  });
}

const STATIC_RULE_SPECS = Object.freeze([
  Object.freeze({ stateKey: 'cnLanguageRule', optKey: 'cnRuleFile', defaultFile: CN_RULE_FILE, sync: syncCnLanguageRuleFile }),
  Object.freeze({ stateKey: 'cleanReplyRule', optKey: 'cleanReplyRuleFile', defaultFile: CLEAN_REPLY_RULE_FILE, sync: syncCleanReplyRuleFile }),
  Object.freeze({ stateKey: 'pwshCommandGuard', optKey: 'pwshRuleFile', defaultFile: PWSH_GUARD_RULE_FILE, sync: syncPwshGuardRuleFile }),
]);

function syncAllStaticRules(state = {}, fileOverrides = {}, { onlyIfMismatched = false } = {}) {
  const src = state && typeof state === 'object' ? state : {};
  const ov = fileOverrides && typeof fileOverrides === 'object' ? fileOverrides : {};
  for (const spec of STATIC_RULE_SPECS) {
    const enabled = src[spec.stateKey] !== false;
    const ruleFile = ov[spec.optKey] || spec.defaultFile;
    if (onlyIfMismatched && enabled === fs.existsSync(ruleFile)) continue;
    spec.sync(enabled, ruleFile);
  }
}

module.exports = {
  CN_RULE_FILE,
  CLEAN_REPLY_RULE_FILE,
  PWSH_GUARD_RULE_FILE,
  CN_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_DEFAULT_TEXT,
  CLEAN_REPLY_RULE_LEGACY_V222_TEXT,
  CLEAN_REPLY_RULE_LEGACY_V225_TEXT,
  CLEAN_REPLY_RULE_LEGACY_V236_TEXT,
  CLEAN_REPLY_RULE_LEGACY_V2316_TEXT,
  PWSH_GUARD_RULE_LEGACY_V2316_TEXT,
  PWSH_GUARD_RULE_DEFAULT_TEXT,
  STATIC_RULE_SPECS,
  syncStaticRuleFile,
  syncCnLanguageRuleFile,
  syncPwshGuardRuleFile,
  syncCleanReplyRuleFile,
  syncAllStaticRules,
};

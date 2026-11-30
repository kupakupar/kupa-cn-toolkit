import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cnCore = require((__H_ROOT + '/lib/cn-core.cjs'));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-v222-test-'));

try {
  // 1. 磁盘内置规则与默认常量逐字节一致（统一 LF 比对），包含适度精简、顺叙结论放文末与防拼造链接声明
  const diskRuleText = fs.readFileSync(cnCore.CLEAN_REPLY_RULE_FILE, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(diskRuleText, cnCore.CLEAN_REPLY_RULE_DEFAULT_TEXT, 'disk clean-reply-rule.md must match CLEAN_REPLY_RULE_DEFAULT_TEXT byte-for-byte');
  assert.ok(diskRuleText.includes('自然顺叙，结论放文末'), 'must include natural order with conclusion at end');
  assert.ok(diskRuleText.includes('适度精简'), 'must include moderate conciseness guidance');
  assert.ok(diskRuleText.includes('绝不猜测拼造网址'), 'must include anti-hallucination URL rule');
  assert.ok(diskRuleText.includes('工具执行过程已被折叠'), 'must account for folded execution process');

  // 1b. 未手改的 v2.2.2 与 v2.2.5 旧默认规则均应无损自动升级为 v2.3.6，而用户手改内容必须原样保留
  const migRuleFile = path.join(tmpRoot, 'rules-mig', 'clean-reply-rule.md');
  fs.mkdirSync(path.dirname(migRuleFile), { recursive: true });
  const oldV222Text = [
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
  fs.writeFileSync(migRuleFile, oldV222Text, 'utf8');
  cnCore.syncCleanReplyRuleFile(true, migRuleFile);
  assert.equal(fs.readFileSync(migRuleFile, 'utf8'), cnCore.CLEAN_REPLY_RULE_DEFAULT_TEXT, 'untouched v2.2.2 default must migrate to v2.3.6');

  const oldV225Text = [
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
  fs.writeFileSync(migRuleFile, oldV225Text, 'utf8');
  cnCore.syncCleanReplyRuleFile(true, migRuleFile);
  assert.equal(fs.readFileSync(migRuleFile, 'utf8'), cnCore.CLEAN_REPLY_RULE_DEFAULT_TEXT, 'untouched v2.2.5 default must migrate to v2.3.6');

  // 2. 默认开启 + 严格布尔校验 + 开关同步 + 保留手改内容
  const dataDir = path.join(tmpRoot, 'data-basic');
  const ruleFile = path.join(tmpRoot, 'rules-basic', 'clean-reply-rule.md');
  assert.equal(cnCore.readState(dataDir).cleanReplyRule, true);

  for (const badVal of ['true', 'false', 1, 0, null]) {
    assert.throws(
      () => cnCore.updateSettings({ cleanReplyRule: badVal }, { dataDir, cleanReplyRuleFile: ruleFile }),
      /布尔值/,
      `should reject non-boolean cleanReplyRule=${JSON.stringify(badVal)}`
    );
  }

  let snap = cnCore.updateSettings({ cleanReplyRule: true }, { dataDir, cleanReplyRuleFile: ruleFile });
  assert.equal(snap.state.cleanReplyRule, true);
  assert.equal(snap.hasCleanReplyRule, true, 'custom cleanReplyRuleFile should be reflected in returned snapshot');
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), cnCore.CLEAN_REPLY_RULE_DEFAULT_TEXT);

  const customText = '---\ntrigger: always_on\n---\n# 用户手改精简规范\n';
  fs.writeFileSync(ruleFile, customText, 'utf8');
  snap = cnCore.updateSettings({ cleanReplyRule: true }, { dataDir, cleanReplyRuleFile: ruleFile });
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), customText, 'must preserve user-edited rule file');

  snap = cnCore.updateSettings({ cleanReplyRule: false }, { dataDir, cleanReplyRuleFile: ruleFile });
  assert.equal(snap.state.cleanReplyRule, false);
  assert.equal(snap.hasCleanReplyRule, false);
  assert.equal(fs.existsSync(ruleFile), false, 'disabling must remove rule file');

  // 3. P1-1 + P2-2: 升级覆盖后若用户之前关闭了规则，即使 app.asar 探测失败，syncInitialState 也必须清理并同步
  const upgDataDir = path.join(tmpRoot, 'data-upgrade');
  const upgRulesDir = path.join(tmpRoot, 'rules-upgrade');
  fs.mkdirSync(upgRulesDir, { recursive: true });
  const upgCn = path.join(upgRulesDir, 'cn.md');
  const upgClean = path.join(upgRulesDir, 'clean.md');
  const upgPwsh = path.join(upgRulesDir, 'pwsh.md');
  const upgFast = path.join(upgRulesDir, 'fast.md');
  // 模拟用户关闭了 cleanReplyRule 与 cnLanguageRule，开启了 pwsh 与 fastMcp
  cnCore.writeState({
    cnLanguageRule: false,
    cleanReplyRule: false,
    pwshCommandGuard: true,
    fastMcpRule: true,
  }, upgDataDir);
  // 模拟插件升级重新释放了被关闭的规则文件，但缺了开启的 fastMcp 文件
  fs.writeFileSync(upgCn, 'bundled cn', 'utf8');
  fs.writeFileSync(upgClean, 'bundled clean', 'utf8');
  fs.writeFileSync(upgPwsh, 'custom pwsh', 'utf8');

  const upgSnap = cnCore.inspectEnvironment({
    dataDir: upgDataDir,
    manualDir: path.join(tmpRoot, 'non-existent-antigravity-dir'),
    syncInitialState: true,
    skipLog: true,
    cnRuleFile: upgCn,
    cleanReplyRuleFile: upgClean,
    pwshRuleFile: upgPwsh,
    fastMcpRuleFile: upgFast,
  });
  assert.ok(upgSnap.detectError, 'expected app.asar detectError for non-existent manualDir');
  assert.equal(fs.existsSync(upgCn), false, 'syncInitialState must delete restored disabled cnLanguageRule');
  assert.equal(fs.existsSync(upgClean), false, 'syncInitialState must delete restored disabled cleanReplyRule');
  assert.equal(upgSnap.hasCnLanguageRule, false);
  assert.equal(upgSnap.hasCleanReplyRule, false);
  assert.equal(fs.readFileSync(upgPwsh, 'utf8'), 'custom pwsh', 'enabled custom rule file must remain untouched');
  assert.equal(fs.existsSync(upgFast), true, 'missing enabled fastMcpRule must be created even if app.asar detection fails');
  assert.equal(upgSnap.hasFastMcpRule, true);

  // 4. P1-2: 多规则批量更新中途失败时，同时回滚 state.json 与先前已触达的规则文件
  // 4a. Case A: clean OFF->ON (新建) + fast ON->OFF (因目录占用删除失败) -> 回滚删除新建的 clean 文件
  const rbDataA = path.join(tmpRoot, 'data-rb-a');
  const rbCleanA = path.join(tmpRoot, 'rules-rb-a', 'clean.md');
  const rbFastDirA = path.join(tmpRoot, 'rules-rb-a', 'fast-blocking-dir');
  fs.mkdirSync(rbFastDirA, { recursive: true });
  cnCore.writeState({ cleanReplyRule: false, fastMcpRule: true }, rbDataA);

  assert.throws(() => {
    cnCore.updateSettings(
      { cleanReplyRule: true, fastMcpRule: false },
      { dataDir: rbDataA, cleanReplyRuleFile: rbCleanA, fastMcpRuleFile: rbFastDirA }
    );
  });
  assert.equal(cnCore.readState(rbDataA).cleanReplyRule, false, 'Case A must roll back cleanReplyRule state');
  assert.equal(cnCore.readState(rbDataA).fastMcpRule, true, 'Case A must roll back fastMcpRule state');
  assert.equal(fs.existsSync(rbCleanA), false, 'Case A must remove newly created orphan clean-reply-rule.md');

  // 4b. Case B: clean ON(用户手改)->OFF (删除) + fast OFF->ON (目标路径是只读/目录写入失败) -> 恢复用户手改 clean 文件
  const rbDataB = path.join(tmpRoot, 'data-rb-b');
  const rbCleanB = path.join(tmpRoot, 'rules-rb-b', 'clean.md');
  const rbFastBlockerB = path.join(tmpRoot, 'rules-rb-b', 'blocker-file');
  fs.mkdirSync(path.dirname(rbCleanB), { recursive: true });
  const userCustomB = '---\ntrigger: always_on\n---\n# 用户的专属手改排版规则\n';
  fs.writeFileSync(rbCleanB, userCustomB, 'utf8');
  // blocker-file 作为普通文件，将其子路径作为 fastMcpRuleFile 会触发 mkdirSync/writeFileSync ENOTDIR/EEXIST 错误
  fs.writeFileSync(rbFastBlockerB, 'not a dir', 'utf8');
  const badFastPathB = path.join(rbFastBlockerB, 'fast.md');
  cnCore.writeState({ cleanReplyRule: true, fastMcpRule: false }, rbDataB);

  assert.throws(() => {
    cnCore.updateSettings(
      { cleanReplyRule: false, fastMcpRule: true },
      { dataDir: rbDataB, cleanReplyRuleFile: rbCleanB, fastMcpRuleFile: badFastPathB }
    );
  });
  assert.equal(cnCore.readState(rbDataB).cleanReplyRule, true, 'Case B must roll back cleanReplyRule state');
  assert.equal(cnCore.readState(rbDataB).fastMcpRule, false, 'Case B must roll back fastMcpRule state');
  assert.equal(fs.readFileSync(rbCleanB, 'utf8'), userCustomB, 'Case B must restore deleted user-edited clean-reply-rule.md byte-for-byte');

  console.log('ALL_CLEAN_REPLY_RULE_TESTS_PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

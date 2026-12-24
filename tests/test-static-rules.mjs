import { PLUGIN_ROOT as __H_ROOT } from './_helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cnCore = require(`${__H_ROOT}/lib/cn-core.cjs`);
const ruleTemplates = require(`${__H_ROOT}/lib/rule-templates.cjs`);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-static-rules-test-'));

// Historical v2.3.17 bundled texts (for verifying real SHA-256 retired cleanup)
const BUNDLED_V2317_CLEAN_REPLY = [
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

const BUNDLED_V2317_PWSH = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: Windows PowerShell 7 命令行避坑与超时防卡死规范',
  '---',
  '',
  '# Windows PowerShell 7 命令行避坑规范',
  '',
  '仅在通过 `pwsh`（PowerShell 7）执行命令时生效；若已配备原生 Python/Bash 工具（如 `agyrs_exec`），优先直接选用对应 `shell` 或 `stdin` 传参，免拼 PowerShell 管道。',
  '',
  '- **引号与转义**：`pwsh` 转义符为反引号 `` ` `` 而非 `\\`，严禁在双引号内用 `\\"` 或 `cmd /c "call \\"...\\""` 嵌套转义；含 `$1`/`${var}` 字面量用单引号 `\'...\'`，多行脚本改走单引号 Here-String 管道（`@\' ... \'@ | python -X utf8 -` / `node -`）或先落盘临时脚本（含空格批处理如 `vcvars64.bat` 写入 `.cmd` 后 `& cmd /c` 执行）。',
  '- **超时防卡死**：调用 `run_command` 且 `IsDaemon` 不为 `true` 时，显式传入 `NotificationTimeoutSeconds`（常规 `60`–`120` 秒，大型编译/全量测试 `180`–`300` 秒）。',
  '',
].join('\n');

try {
  // 1. 仓库 rules/ 仅保留 cn-language-rule.md，退役规则不预置
  assert.equal(fs.existsSync(cnCore.CN_RULE_FILE), true, 'cn-language-rule.md 应存在于 rules/ 目录');
  assert.equal(fs.existsSync(ruleTemplates.RETIRED_CLEAN_REPLY_RULE_FILE), false, 'clean-reply-rule.md 已彻底下线，不应存在');
  assert.equal(fs.existsSync(ruleTemplates.RETIRED_PWSH_GUARD_RULE_FILE), false, 'pwsh-command-rule.md 已彻底下线，不应存在');
  assert.equal(ruleTemplates.RETIRED_CLEAN_REPLY_HASHES.size, 5);
  assert.equal(ruleTemplates.RETIRED_PWSH_GUARD_HASHES.size, 4);

  // 2. cnLanguageRule 默认开启 + 严格布尔校验 + 开关同步 + 保留手改内容 + 旧版迁移
  const dataDir = path.join(tmpRoot, 'data-basic');
  const ruleFile = path.join(tmpRoot, 'rules-basic', 'cn-language-rule.md');
  assert.equal(cnCore.readState(dataDir).cnLanguageRule, true, 'cnLanguageRule 默认应为 true');

  for (const badVal of ['true', 'false', 1, 0, null]) {
    assert.throws(
      () => cnCore.updateSettings({ cnLanguageRule: badVal }, { dataDir, cnRuleFile: ruleFile }),
      /布尔值/,
      `should reject non-boolean cnLanguageRule=${JSON.stringify(badVal)}`
    );
  }

  let snap = cnCore.updateSettings({ cnLanguageRule: true }, { dataDir, cnRuleFile: ruleFile });
  assert.equal(snap.state.cnLanguageRule, true);
  assert.equal(snap.hasCnLanguageRule, true);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), cnCore.CN_RULE_DEFAULT_TEXT);

  // 未手改的旧版 cn-language-rule.md（含 CRLF）自动升级为最新模板
  fs.writeFileSync(ruleFile, ruleTemplates.CN_RULE_LEGACY_TEXT.replace(/\n/g, '\r\n'), 'utf8');
  cnCore.syncCnLanguageRuleFile(true, ruleFile);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), cnCore.CN_RULE_DEFAULT_TEXT, 'untouched legacy cn rule must migrate');

  // 用户手改内容必须原样保留
  const customText = '---\ntrigger: always_on\n---\n# 用户手改中文规范\n';
  fs.writeFileSync(ruleFile, customText, 'utf8');
  snap = cnCore.updateSettings({ cnLanguageRule: true }, { dataDir, cnRuleFile: ruleFile });
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), customText, 'must preserve user-edited rule file');

  snap = cnCore.updateSettings({ cnLanguageRule: false }, { dataDir, cnRuleFile: ruleFile });
  assert.equal(snap.state.cnLanguageRule, false);
  assert.equal(snap.hasCnLanguageRule, false);
  assert.equal(fs.existsSync(ruleFile), false, 'disabling must remove rule file');

  // 3. 升级同步：关闭的 cn-language-rule.md 被删除；未手改的退役 clean-reply / pwsh 规则被自动清理；手改退役规则保留不动
  const upgDataDir = path.join(tmpRoot, 'data-upgrade');
  const upgRulesDir = path.join(tmpRoot, 'rules-upgrade');
  fs.mkdirSync(upgRulesDir, { recursive: true });
  const upgCn = path.join(upgRulesDir, 'cn.md');
  const upgCleanUntouched = path.join(upgRulesDir, 'clean-untouched.md');
  const upgPwshUntouched = path.join(upgRulesDir, 'pwsh-untouched.md');
  const upgCleanEdited = path.join(upgRulesDir, 'clean-edited.md');
  const upgPwshEdited = path.join(upgRulesDir, 'pwsh-edited.md');

  cnCore.writeState({ cnLanguageRule: false }, upgDataDir);
  fs.writeFileSync(upgCn, cnCore.CN_RULE_DEFAULT_TEXT, 'utf8');
  fs.writeFileSync(upgCleanUntouched, BUNDLED_V2317_CLEAN_REPLY.replace(/\n/g, '\r\n'), 'utf8');
  fs.writeFileSync(upgPwshUntouched, BUNDLED_V2317_PWSH, 'utf8');
  fs.writeFileSync(upgCleanEdited, '# 用户自定义排版规则\n', 'utf8');
  fs.writeFileSync(upgPwshEdited, '# 用户自定义终端规则\n', 'utf8');

  const upgSnap = cnCore.inspectEnvironment({
    dataDir: upgDataDir,
    manualDir: path.join(tmpRoot, 'non-existent-antigravity-dir'),
    syncInitialState: true,
    skipLog: true,
    cnRuleFile: upgCn,
    cleanReplyRuleFile: upgCleanUntouched,
    pwshRuleFile: upgPwshUntouched,
  });
  assert.ok(upgSnap.detectError, 'expected app.asar detectError for non-existent manualDir');
  assert.equal(fs.existsSync(upgCn), false, 'syncInitialState must delete restored disabled cnLanguageRule');
  assert.equal(fs.existsSync(upgCleanUntouched), false, 'syncInitialState must clean untouched retired clean-reply-rule.md');
  assert.equal(fs.existsSync(upgPwshUntouched), false, 'syncInitialState must clean untouched retired pwsh-command-rule.md');
  assert.equal(upgSnap.hasCnLanguageRule, false);
  assert.equal('hasCleanReplyRule' in upgSnap, false, 'snapshot must not expose retired hasCleanReplyRule');
  assert.equal('hasPwshGuardRule' in upgSnap, false, 'snapshot must not expose retired hasPwshGuardRule');

  // 用户手改过的旧规则文件绝不能误删
  assert.equal(
    ruleTemplates.cleanupRetiredRuleFile(upgCleanEdited, ruleTemplates.RETIRED_CLEAN_REPLY_HASHES),
    false,
    'must NOT delete user-edited clean-reply-rule.md'
  );
  assert.equal(
    ruleTemplates.cleanupRetiredRuleFile(upgPwshEdited, ruleTemplates.RETIRED_PWSH_GUARD_HASHES),
    false,
    'must NOT delete user-edited pwsh-command-rule.md'
  );
  assert.equal(fs.existsSync(upgCleanEdited), true);
  assert.equal(fs.existsSync(upgPwshEdited), true);

  // 4. 规则同步失败时原子回滚 state.json
  const rbDataA = path.join(tmpRoot, 'data-rb-a');
  const rbCnDirA = path.join(tmpRoot, 'rules-rb-a', 'cn-blocking-dir');
  fs.mkdirSync(rbCnDirA, { recursive: true });
  cnCore.writeState({ cnLanguageRule: true }, rbDataA);
  assert.throws(() => {
    cnCore.updateSettings({ cnLanguageRule: false }, { dataDir: rbDataA, cnRuleFile: rbCnDirA });
  });
  assert.equal(cnCore.readState(rbDataA).cnLanguageRule, true, 'Case A must roll back cnLanguageRule state');

  const rbDataB = path.join(tmpRoot, 'data-rb-b');
  const rbBlockerB = path.join(tmpRoot, 'rules-rb-b', 'blocker-file');
  fs.mkdirSync(path.dirname(rbBlockerB), { recursive: true });
  fs.writeFileSync(rbBlockerB, 'not a dir', 'utf8');
  cnCore.writeState({ cnLanguageRule: false }, rbDataB);
  assert.throws(() => {
    cnCore.updateSettings({ cnLanguageRule: true }, { dataDir: rbDataB, cnRuleFile: path.join(rbBlockerB, 'cn.md') });
  });
  assert.equal(cnCore.readState(rbDataB).cnLanguageRule, false, 'Case B must roll back cnLanguageRule state');

  // 5. 向后兼容：旧 state.json 中残留的已下线开关均静默忽略且不暴露在新状态中
  const legacyDataDir = path.join(tmpRoot, 'data-legacy-keys');
  fs.mkdirSync(legacyDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDataDir, 'state.json'),
    JSON.stringify({
      enableContextMonitor: true,
      enableCn: true,
      enableProcessFold: true,
      localMtProfile: 'bergamot',
      enableTaskNotify: false,
      fastMcpRule: false,
      cleanReplyRule: true,
      pwshCommandGuard: true,
    }),
    'utf8'
  );
  const legacyState = cnCore.readState(legacyDataDir);
  assert.equal(legacyState.enableContextMonitor, true);
  assert.equal('enableCn' in legacyState, false);
  assert.equal('enableProcessFold' in legacyState, false);
  assert.equal('localMtProfile' in legacyState, false);
  assert.equal('enableTaskNotify' in legacyState, false);
  assert.equal('fastMcpRule' in legacyState, false);
  assert.equal('cleanReplyRule' in legacyState, false);
  assert.equal('pwshCommandGuard' in legacyState, false);

  console.log('ALL_STATIC_RULES_TESTS_PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

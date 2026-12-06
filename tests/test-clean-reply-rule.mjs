import { PLUGIN_ROOT as __H_ROOT } from './_helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cnCore = require(`${__H_ROOT}/lib/cn-core.cjs`);
const ruleTemplates = require(`${__H_ROOT}/lib/rule-templates.cjs`);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-clean-reply-test-'));

try {
  // 1. 磁盘内置规则与默认常量逐字节一致（统一 LF 比对），包含过程汇报豁免、按场景安排结论位置、文末链接限 8 个与防拼造链接声明
  const diskRuleText = fs.readFileSync(cnCore.CLEAN_REPLY_RULE_FILE, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(diskRuleText, cnCore.CLEAN_REPLY_RULE_DEFAULT_TEXT, 'disk clean-reply-rule.md must match CLEAN_REPLY_RULE_DEFAULT_TEXT byte-for-byte');
  assert.ok(diskRuleText.includes('本规则仅约束**最终收尾回复**'), 'must exempt mid-task plan and progress reporting');
  assert.ok(diskRuleText.includes('按场景安排结论位置'), 'must support context-aware conclusion placement');
  assert.ok(diskRuleText.includes('最多列 8 个核心文件'), 'must cap trailing file link wall at 8');
  assert.ok(diskRuleText.includes('绝不猜测拼造网址'), 'must include anti-hallucination URL rule');
  assert.ok(diskRuleText.includes('工具执行过程已被折叠'), 'must account for folded execution process');

  // 1b. 未手改的 v2.2.2、v2.2.5、v2.3.6 旧默认规则均应无损自动升级为当前默认版，而用户手改内容必须原样保留
  const migRuleFile = path.join(tmpRoot, 'rules-mig', 'clean-reply-rule.md');
  fs.mkdirSync(path.dirname(migRuleFile), { recursive: true });
  for (const [label, legacyText] of [
    ['v2.2.2', ruleTemplates.CLEAN_REPLY_RULE_LEGACY_V222_TEXT],
    ['v2.2.5', ruleTemplates.CLEAN_REPLY_RULE_LEGACY_V225_TEXT],
    ['v2.3.6', ruleTemplates.CLEAN_REPLY_RULE_LEGACY_V236_TEXT],
    ['v2.3.16', ruleTemplates.CLEAN_REPLY_RULE_LEGACY_V2316_TEXT],
  ]) {
    fs.writeFileSync(migRuleFile, legacyText, 'utf8');
    cnCore.syncCleanReplyRuleFile(true, migRuleFile);
    assert.equal(
      fs.readFileSync(migRuleFile, 'utf8'),
      cnCore.CLEAN_REPLY_RULE_DEFAULT_TEXT,
      `untouched ${label} default must migrate to latest default`
    );
  }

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

  // 3. 升级覆盖后若用户之前关闭了规则，即使 app.asar 探测失败，syncInitialState 也必须清理并同步
  const upgDataDir = path.join(tmpRoot, 'data-upgrade');
  const upgRulesDir = path.join(tmpRoot, 'rules-upgrade');
  fs.mkdirSync(upgRulesDir, { recursive: true });
  const upgCn = path.join(upgRulesDir, 'cn.md');
  const upgClean = path.join(upgRulesDir, 'clean.md');
  const upgPwsh = path.join(upgRulesDir, 'pwsh.md');
  // 模拟用户关闭了 cleanReplyRule 与 cnLanguageRule，开启了 pwshCommandGuard
  cnCore.writeState({
    cnLanguageRule: false,
    cleanReplyRule: false,
    pwshCommandGuard: true,
  }, upgDataDir);
  // 模拟插件升级重新释放了被关闭的规则文件，但缺了开启的 pwsh 文件
  fs.writeFileSync(upgCn, 'bundled cn', 'utf8');
  fs.writeFileSync(upgClean, 'bundled clean', 'utf8');

  const upgSnap = cnCore.inspectEnvironment({
    dataDir: upgDataDir,
    manualDir: path.join(tmpRoot, 'non-existent-antigravity-dir'),
    syncInitialState: true,
    skipLog: true,
    cnRuleFile: upgCn,
    cleanReplyRuleFile: upgClean,
    pwshRuleFile: upgPwsh,
  });
  assert.ok(upgSnap.detectError, 'expected app.asar detectError for non-existent manualDir');
  assert.equal(fs.existsSync(upgCn), false, 'syncInitialState must delete restored disabled cnLanguageRule');
  assert.equal(fs.existsSync(upgClean), false, 'syncInitialState must delete restored disabled cleanReplyRule');
  assert.equal(upgSnap.hasCnLanguageRule, false);
  assert.equal(upgSnap.hasCleanReplyRule, false);
  assert.equal(fs.existsSync(upgPwsh), true, 'missing enabled pwshCommandGuard rule must be created even if app.asar detection fails');
  assert.equal(upgSnap.hasPwshGuardRule, true);

  // 4. 多规则批量更新中途失败时，同时回滚 state.json 与先前已触达的规则文件
  // 4a. Case A: clean OFF->ON (新建) + pwsh ON->OFF (因目录占用删除失败) -> 回滚删除新建的 clean 文件
  const rbDataA = path.join(tmpRoot, 'data-rb-a');
  const rbCleanA = path.join(tmpRoot, 'rules-rb-a', 'clean.md');
  const rbPwshDirA = path.join(tmpRoot, 'rules-rb-a', 'pwsh-blocking-dir');
  fs.mkdirSync(rbPwshDirA, { recursive: true });
  cnCore.writeState({ cleanReplyRule: false, pwshCommandGuard: true }, rbDataA);

  assert.throws(() => {
    cnCore.updateSettings(
      { cleanReplyRule: true, pwshCommandGuard: false },
      { dataDir: rbDataA, cleanReplyRuleFile: rbCleanA, pwshRuleFile: rbPwshDirA }
    );
  });
  assert.equal(cnCore.readState(rbDataA).cleanReplyRule, false, 'Case A must roll back cleanReplyRule state');
  assert.equal(cnCore.readState(rbDataA).pwshCommandGuard, true, 'Case A must roll back pwshCommandGuard state');
  assert.equal(fs.existsSync(rbCleanA), false, 'Case A must remove newly created orphan clean-reply-rule.md');

  // 4b. Case B: clean ON(用户手改)->OFF (删除) + pwsh OFF->ON (目标路径父级为文件导致写入失败) -> 恢复用户手改 clean 文件
  const rbDataB = path.join(tmpRoot, 'data-rb-b');
  const rbCleanB = path.join(tmpRoot, 'rules-rb-b', 'clean.md');
  const rbPwshBlockerB = path.join(tmpRoot, 'rules-rb-b', 'blocker-file');
  fs.mkdirSync(path.dirname(rbCleanB), { recursive: true });
  const userCustomB = '---\ntrigger: always_on\n---\n# 用户的专属手改排版规则\n';
  fs.writeFileSync(rbCleanB, userCustomB, 'utf8');
  fs.writeFileSync(rbPwshBlockerB, 'not a dir', 'utf8');
  const badPwshPathB = path.join(rbPwshBlockerB, 'pwsh.md');
  cnCore.writeState({ cleanReplyRule: true, pwshCommandGuard: false }, rbDataB);

  assert.throws(() => {
    cnCore.updateSettings(
      { cleanReplyRule: false, pwshCommandGuard: true },
      { dataDir: rbDataB, cleanReplyRuleFile: rbCleanB, pwshRuleFile: badPwshPathB }
    );
  });
  assert.equal(cnCore.readState(rbDataB).cleanReplyRule, true, 'Case B must roll back cleanReplyRule state');
  assert.equal(cnCore.readState(rbDataB).pwshCommandGuard, false, 'Case B must roll back pwshCommandGuard state');
  assert.equal(fs.readFileSync(rbCleanB, 'utf8'), userCustomB, 'Case B must restore deleted user-edited clean-reply-rule.md byte-for-byte');

  // 5. 向后兼容：旧 state.json 中残留的已下线开关（enableTaskNotify / fastMcpRule）应被静默忽略不抛错
  const legacyDataDir = path.join(tmpRoot, 'data-legacy-keys');
  fs.mkdirSync(legacyDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDataDir, 'state.json'),
    JSON.stringify({ enableCn: true, enableTaskNotify: false, fastMcpRule: false, cleanReplyRule: true }),
    'utf8'
  );
  const legacyState = cnCore.readState(legacyDataDir);
  assert.equal(legacyState.enableCn, true);
  assert.equal(legacyState.cleanReplyRule, true);
  assert.equal('enableTaskNotify' in legacyState, false);
  assert.equal('fastMcpRule' in legacyState, false);

  console.log('ALL_CLEAN_REPLY_RULE_TESTS_PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

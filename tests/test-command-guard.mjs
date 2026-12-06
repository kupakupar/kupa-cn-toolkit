import { PLUGIN_ROOT as __H_ROOT, toFileUrl as __toFileUrl, getTestArtifactDir as __getArtifactDir, readPluginVersion as __readPluginVersion } from './_helpers.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN_ROOT = __H_ROOT;
const require = createRequire(import.meta.url);

const commandGuard = require(join(PLUGIN_ROOT, 'lib', 'command-guard.cjs'));
const cnCore = require(join(PLUGIN_ROOT, 'lib', 'cn-core.cjs'));

const tempBase = mkdtempSync(join(tmpdir(), 'kupadesk-cmd-guard-test-'));

try {
  const turboCfg = join(tempBase, 'config-turbo.json');
  const defaultCfg = join(tempBase, 'config-ask.json');
  writeFileSync(
    turboCfg,
    JSON.stringify({
      userSettings: {
        permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO',
        autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER',
      },
    }),
    'utf8'
  );
  writeFileSync(
    defaultCfg,
    JSON.stringify({
      userSettings: {
        permissionPreset: 'AGENT_PERMISSION_PRESET_REVIEW',
        autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF',
      },
    }),
    'utf8'
  );

  // 1. 4 条真实日志踩坑命令必须全部 deny（且绝不包含 overwrite）
  const badCommands = [
    {
      name: 'curl + python -c f\\" 字符串',
      cmd: 'curl.exe -sSL "https://example.com" | python -c "import sys; print(f\\"{a[\'name\']}\\")"',
      code: 'pwsh_backslash_quote',
    },
    {
      name: 'cmd /c call \\"vcvars64.bat\\" 嵌套转义',
      cmd: 'cmd /c "call \\"C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat\\" && cmake -S . -B build"',
      code: 'pwsh_cmd_escaped_quote',
    },
    {
      name: 'python -X utf8 -c 内含 \\"V f=%d...\\"',
      cmd: 'python -X utf8 -c "print(\\"V f=%d\\")"',
      code: 'pwsh_backslash_quote',
    },
    {
      name: 'python -c 内含 struct.unpack_from(\\"<f\\"',
      cmd: 'python -X utf8 -c "import struct; print(struct.unpack_from(\\"<f\\", b\'1234\', 0))"',
      code: 'pwsh_backslash_quote',
    },
  ];
  for (const item of badCommands) {
    const hazard = commandGuard.detectPwshCommandHazard(item.cmd, { platform: 'win32' });
    assert.ok(hazard, `应检出高危命令: ${item.name}`);
    assert.equal(hazard.code, item.code, `命中错误码不符: ${item.name}`);

    const hookRes = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: item.cmd } } },
      { state: { pwshCommandGuard: true }, platform: 'win32', configPath: turboCfg }
    );
    assert.equal(hookRes.decision, 'deny', `必须拦截: ${item.name}`);
    assert.equal(hookRes.overwrite, undefined, `绝不允许自动篡改 CommandLine: ${item.name}`);
    assert.ok(hookRes.reason && hookRes.reason.length > 10);
  }
  console.log('Test 1 (4 条真实日志高危转义命令只拒不改) PASSED');

  // 2. 未闭合单引号 / 双引号 / Here-String 必须拦截
  const unclosedCases = [
    "python -c 'print(1)",
    'node -e "console.log(1)',
    "@'\nimport sys\nprint(sys.version)",
    '@"\nline 1\n',
  ];
  for (const cmd of unclosedCases) {
    const hz = commandGuard.detectPwshCommandHazard(cmd, { platform: 'win32' });
    assert.ok(hz, `未闭合语法应拦截: ${cmd}`);
    assert.equal(hz.code, 'pwsh_unterminated_quote');
  }
  console.log('Test 2 (未闭合引号与 Here-String 拦截) PASSED');

  // 3. 合法 Windows / pwsh 命令必须零误杀
  const safeCommands = [
    "@'\nimport sys\nprint(\"ok\")\n'@ | python -X utf8 -",
    'python -X utf8 -c \'print(\\"literal inside single quotes\\")\'',
    'node -e "console.log(\'ok\')"',
    'robocopy "C:\\src\\" "D:\\dst\\" /E',
    'git status && npm test',
    '@"\nHello ``"world"\n"@ | Out-Host',
    '# user\'s comment with apostrophe\npython --version',
  ];
  for (const cmd of safeCommands) {
    const hz = commandGuard.detectPwshCommandHazard(cmd, { platform: 'win32' });
    assert.equal(hz, null, `合法命令不应误拦: ${cmd} -> ${hz?.code}`);
  }
  console.log('Test 3 (合法 Here-String/单引号/目录反斜杠零误杀) PASSED');

  // 4. 超时兜底仅补 NotificationTimeoutSeconds（绝不改 CommandLine、区分 Turbo/非Turbo、尊重关闭状态）
  {
    const noTimeoutTurbo = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: 'python -m pytest -v' } } },
      { state: { pwshCommandGuard: true }, platform: 'win32', configPath: turboCfg }
    );
    assert.deepEqual(noTimeoutTurbo, {
      decision: 'allow',
      overwrite: { NotificationTimeoutSeconds: 180 },
    });
    assert.equal('CommandLine' in (noTimeoutTurbo.overwrite || {}), false);

    const noTimeoutReview = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: 'python -m pytest -v' } } },
      { state: { pwshCommandGuard: true }, platform: 'win32', configPath: defaultCfg }
    );
    assert.deepEqual(noTimeoutReview, {
      decision: 'ask',
      overwrite: { NotificationTimeoutSeconds: 180 },
    });

    const withTimeout = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: 'python -m pytest', NotificationTimeoutSeconds: 60 } } },
      { state: { pwshCommandGuard: true }, platform: 'win32', configPath: turboCfg }
    );
    assert.deepEqual(withTimeout, { decision: 'allow' });

    const withTimeoutReview = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: 'python -m pytest', NotificationTimeoutSeconds: 60 } } },
      { state: { pwshCommandGuard: true }, platform: 'win32', configPath: defaultCfg }
    );
    assert.deepEqual(withTimeoutReview, { decision: 'ask' });

    const daemonCmd = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: 'node server.js', IsDaemon: true } } },
      { state: { pwshCommandGuard: true }, platform: 'win32', configPath: turboCfg }
    );
    assert.deepEqual(daemonCmd, { decision: 'allow' });

    const disabledCmd = commandGuard.evaluatePreToolUseRunCommand(
      { toolCall: { name: 'run_command', args: { CommandLine: 'python -c "print(\\"hi\\")"' } } },
      { state: { pwshCommandGuard: false }, platform: 'win32', configPath: turboCfg }
    );
    assert.deepEqual(disabledCmd, { decision: 'allow' }, '开关关闭时应明确返回 allow/ask 放行');
  }
  console.log('Test 4 (超时唤醒兜底、权限边界与开关关闭) PASSED');

  // 5. cn-core.cjs 状态归一化、规则同步（不覆盖手改 + 关闭删除）与默认开关
  {
    const cnDir = join(tempBase, 'cn-data');
    mkdirSync(cnDir, { recursive: true });
    const ruleTemp = join(tempBase, 'rules', 'pwsh-command-rule.md');

    const defState = cnCore.readState(cnDir);
    assert.equal(defState.pwshCommandGuard, true);

    cnCore.syncPwshGuardRuleFile(true, ruleTemp);
    assert.equal(readFileSync(ruleTemp, 'utf8'), cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT);
    assert.equal(cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT.includes('trigger: always_on'), true);
    assert.equal(cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT.includes('alwaysApply: true'), true);

    // 旧版无 frontmatter 及 v2.3.16 默认规则应自动迁移到最新版
    writeFileSync(ruleTemp, cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT.replace(/^---[\s\S]*?---\n\n/, ''), 'utf8');
    cnCore.syncPwshGuardRuleFile(true, ruleTemp);
    assert.equal(readFileSync(ruleTemp, 'utf8'), cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT, '旧版无 frontmatter 规则应平滑迁移');

    const ruleTemplates = require(join(PLUGIN_ROOT, 'lib', 'rule-templates.cjs'));
    writeFileSync(ruleTemp, ruleTemplates.PWSH_GUARD_RULE_LEGACY_V2316_TEXT, 'utf8');
    cnCore.syncPwshGuardRuleFile(true, ruleTemp);
    assert.equal(readFileSync(ruleTemp, 'utf8'), cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT, 'v2.3.16 旧版 pwsh 规则应平滑迁移至瘦身版');

    writeFileSync(ruleTemp, '# 自定义保留\n', 'utf8');
    cnCore.syncPwshGuardRuleFile(true, ruleTemp);
    assert.equal(readFileSync(ruleTemp, 'utf8'), '# 自定义保留\n', '不得覆盖用户手动修改的规则内容');

    const updatedOff = cnCore.updateSettings(
      { pwshCommandGuard: false },
      { dataDir: cnDir, pwshRuleFile: ruleTemp, manualDir: 'C:/nonexistent-ag' }
    );
    assert.equal(updatedOff.state.pwshCommandGuard, false);
    assert.throws(() => readFileSync(ruleTemp, 'utf8'), /ENOENT/);

    const updatedOn = cnCore.updateSettings(
      { pwshCommandGuard: true },
      { dataDir: cnDir, pwshRuleFile: ruleTemp, manualDir: 'C:/nonexistent-ag' }
    );
    assert.equal(updatedOn.state.pwshCommandGuard, true);
    assert.equal(readFileSync(ruleTemp, 'utf8'), cnCore.PWSH_GUARD_RULE_DEFAULT_TEXT);
  }
  console.log('Test 5 (cn-core 状态与 pwsh-command-rule.md 同步) PASSED');

  // 6. 真实拉起 hooks/command-guard.mjs 校验 stdin/stdout 契约与容错
  {
    const hookScript = join(PLUGIN_ROOT, 'hooks', 'command-guard.mjs');
    const denyPayload = JSON.stringify({
      toolCall: { name: 'run_command', args: { CommandLine: 'python -c "print(\\"hello\\")"' } },
    });
    const outDeny = JSON.parse(
      execFileSync(process.execPath, [hookScript], { input: denyPayload, encoding: 'utf8' }).trim()
    );
    assert.equal(outDeny.decision, 'deny');
    assert.equal(outDeny.overwrite, undefined);

    const safePayload = JSON.stringify({
      toolCall: { name: 'run_command', args: { CommandLine: 'git status', NotificationTimeoutSeconds: 30 } },
    });
    const expectedFallback = commandGuard.isAutoExecTrusted() ? 'allow' : 'ask';
    const outSafe = JSON.parse(
      execFileSync(process.execPath, [hookScript], { input: safePayload, encoding: 'utf8' }).trim()
    );
    assert.deepEqual(outSafe, { decision: expectedFallback });

    const outMalformed = JSON.parse(
      execFileSync(process.execPath, [hookScript], { input: '{broken json', encoding: 'utf8' }).trim()
    );
    assert.deepEqual(outMalformed, { decision: expectedFallback }, '非法输入必须静默返回合规放行 decision 并退出码 0');
  }
  console.log('Test 6 (hooks/command-guard.mjs 子进程 stdin/stdout 实测) PASSED');

  console.log('\nALL COMMAND GUARD TESTS PASSED!');
} finally {
  rmSync(tempBase, { recursive: true, force: true });
}

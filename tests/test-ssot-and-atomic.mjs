import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const atomicFs = require(path.join(PLUGIN_ROOT, 'lib/atomic-fs.cjs'));
const runtimeConfig = require(path.join(PLUGIN_ROOT, 'lib/runtime-config.cjs'));
const ruleTemplates = require(path.join(PLUGIN_ROOT, 'lib/rule-templates.cjs'));
const cnCore = require(path.join(PLUGIN_ROOT, 'lib/cn-core.cjs'));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-ssot-test-'));

try {
  // 1. atomicWriteJsonSync & readJsonSafeSync with corrupt backup protection
  const jsonPath = path.join(tmpDir, 'nested', 'ledger.json');
  atomicFs.atomicWriteJsonSync(jsonPath, { version: 1, ok: true });
  const okRead = atomicFs.readJsonSafeSync(jsonPath, { fallback: null });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.data.ok, true);

  // Verify no leftover .tmp files
  const entriesAfterWrite = fs.readdirSync(path.dirname(jsonPath));
  assert.deepEqual(entriesAfterWrite, ['ledger.json']);

  // Corrupt the JSON and verify backupCorrupt preserves it with random suffix
  fs.writeFileSync(jsonPath, '{corrupted json', 'utf8');
  const badRead = atomicFs.readJsonSafeSync(jsonPath, { fallback: { recovered: true }, backupCorrupt: true });
  assert.equal(badRead.ok, false);
  assert.equal(badRead.corrupt, true);
  assert.equal(badRead.data.recovered, true);
  assert.ok(badRead.corruptBackup && fs.existsSync(badRead.corruptBackup), '损坏 JSON 必须生成 .corrupt 备份文件');
  assert.match(path.basename(badRead.corruptBackup), /\.corrupt\.\d+\.[0-9a-f]{8}$/);
  assert.equal(fs.readFileSync(badRead.corruptBackup, 'utf8'), '{corrupted json');

  // Verify non-corrupt I/O error (e.g. reading a directory as a JSON file) NEVER marks corrupt or renames it
  const dirAsFile = path.join(tmpDir, 'dir-as-json');
  fs.mkdirSync(dirAsFile);
  const ioErrRead = atomicFs.readJsonSafeSync(dirAsFile, { fallback: { io: true }, backupCorrupt: true });
  assert.equal(ioErrRead.ok, false);
  assert.equal(ioErrRead.corrupt, false);
  assert.equal(ioErrRead.corruptBackup, '');
  assert.equal(fs.existsSync(dirAsFile), true, '非 SyntaxError 的 I/O 错误绝不能重命名原路径');

  // Verify custom pluginRoot version lookup does not leak default cached version on missing dir
  assert.equal(runtimeConfig.getPluginVersion(path.join(tmpDir, 'missing-root')), '0.0.0');

  // 2. runtime-config SSOT assertions
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(runtimeConfig.getPluginVersion(), pkg.version);
  assert.equal(runtimeConfig.CDP_FEATURE_SPECS.length, 8);
  const featsAllOff = runtimeConfig.extractCdpFeatures({
    enableCn: false,
    enableContextMonitor: false,
    enableQuotaBadge: false,
    enableProcessFold: false,
    enableFileReveal: false,
    enableTopbarWidget: false,
    enablePromptPredict: false,
    enablePromptPresets: false,
  });
  for (const val of Object.values(featsAllOff)) assert.equal(val, false);

  const teardownExpr = runtimeConfig.buildCdpTeardownExpression(['__kupadeskDesktopDestroy']);
  assert.ok(teardownExpr.includes('__agCnLocalizationDestroy'), 'teardown 必须覆盖 __agCnLocalizationDestroy');
  assert.ok(teardownExpr.includes('__agFileRevealDestroy'), 'teardown 必须覆盖 __agFileRevealDestroy');
  assert.ok(teardownExpr.includes('__agQuotaBadgeDestroy'));
  assert.ok(teardownExpr.includes('__agProcessFoldDestroy'));
  assert.ok(teardownExpr.includes('__agPromptPresetsDestroy'));

  // 3. cn-core strict unified boolean validation (no silent Boolean("false") -> true)
  const dataDir = path.join(tmpDir, 'cn-data');
  for (const key of ['enableCn', 'enableContextMonitor', 'enableFileReveal', 'autoChineseTitle', 'pwshCommandGuard']) {
    assert.throws(
      () => cnCore.updateSettings({ [key]: 'false' }, { dataDir, manualDir: path.join(tmpDir, 'missing') }),
      /必须为布尔值/,
      `${key} 传入字符串 'false' 必须拒绝而非静默转 true`
    );
  }

  // 4. rule-templates LF-normalized migration preserves custom edits and migrates CRLF legacy (v2.2.5 & v2.3.6)
  const customRule = path.join(tmpDir, 'rules', 'clean-reply-rule.md');
  fs.mkdirSync(path.dirname(customRule), { recursive: true });
  fs.writeFileSync(customRule, ruleTemplates.CLEAN_REPLY_RULE_LEGACY_V225_TEXT.replace(/\n/g, '\r\n'), 'utf8');
  ruleTemplates.syncCleanReplyRuleFile(true, customRule);
  assert.equal(fs.readFileSync(customRule, 'utf8'), ruleTemplates.CLEAN_REPLY_RULE_DEFAULT_TEXT);

  fs.writeFileSync(customRule, ruleTemplates.CLEAN_REPLY_RULE_LEGACY_V236_TEXT.replace(/\n/g, '\r\n'), 'utf8');
  ruleTemplates.syncCleanReplyRuleFile(true, customRule);
  assert.equal(fs.readFileSync(customRule, 'utf8'), ruleTemplates.CLEAN_REPLY_RULE_DEFAULT_TEXT);

  console.log('ALL SSOT & ATOMIC-FS TESTS PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

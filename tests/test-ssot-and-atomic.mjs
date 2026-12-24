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
  assert.equal(runtimeConfig.CDP_FEATURE_SPECS.length, 4);
  const featsDefault = runtimeConfig.extractCdpFeatures({});
  assert.deepEqual(Object.keys(featsDefault).sort(), ['contextMonitor', 'fileReveal', 'promptPresets', 'quotaBadge']);
  const featsAllOff = runtimeConfig.extractCdpFeatures({
    enableContextMonitor: false,
    enableQuotaBadge: false,
    enableFileReveal: false,
    enablePromptPresets: false,
  });
  for (const val of Object.values(featsAllOff)) assert.equal(val, false);

  const teardownExpr = runtimeConfig.buildCdpTeardownExpression(['__kupadeskDesktopDestroy']);
  assert.ok(teardownExpr.includes('__agFileRevealDestroy'), 'teardown 必须覆盖 __agFileRevealDestroy');
  assert.ok(teardownExpr.includes('__agQuotaBadgeDestroy'));
  assert.ok(teardownExpr.includes('__agPromptPresetsDestroy'));
  assert.equal(teardownExpr.includes('__agCnLocalizationDestroy'), false, 'teardown 不应残留已退役的 __agCnLocalizationDestroy');
  assert.equal(teardownExpr.includes('__agProcessFoldDestroy'), false, 'teardown 不应残留已退役的 __agProcessFoldDestroy');
  assert.equal(teardownExpr.includes('__agPromptPredictDestroy'), false, 'teardown 不应残留已下线的 __agPromptPredictDestroy');

  // Owner-guarded teardown: dying old sidecar must NOT wipe a newer sidecar's live modules
  const vm = require('node:vm');
  const guardedExpr = runtimeConfig.buildCdpTeardownExpression(['__kupadeskDesktopDestroy'], { expectedOwnerId: 'owner-old' });
  let destroyCalls = 0;
  const sbNewOwner = { window: { __kupaCdpOwnerId: 'owner-new', __kupadeskDesktopDestroy: () => { destroyCalls++; } } };
  const skipRes = vm.runInNewContext(guardedExpr, sbNewOwner);
  assert.equal(skipRes.skipped, true, '页面已由新 Sidecar 接管时旧进程 teardown 必须跳过');
  assert.equal(destroyCalls, 0);
  const sbSameOwner = { window: { __kupaCdpOwnerId: 'owner-old', __kupadeskDesktopDestroy: () => { destroyCalls++; } } };
  const runRes = vm.runInNewContext(guardedExpr, sbSameOwner);
  assert.equal(runRes.skipped, false, 'ownerId 匹配时应正常执行 teardown');
  assert.equal(destroyCalls, 1);

  // 3. cn-core strict unified boolean validation (no silent Boolean("false") -> true)
  const dataDir = path.join(tmpDir, 'cn-data');
  for (const key of ['enableContextMonitor', 'enableQuotaBadge', 'enableFileReveal', 'enablePromptPresets', 'autoChineseTitle', 'cnLanguageRule']) {
    assert.throws(
      () => cnCore.updateSettings({ [key]: 'false' }, { dataDir, manualDir: path.join(tmpDir, 'missing') }),
      /必须为布尔值/,
      `${key} 传入字符串 'false' 必须拒绝而非静默转 true`
    );
  }

  // 4. rule-templates LF-normalized migration preserves custom edits and migrates CRLF legacy
  const customRule = path.join(tmpDir, 'rules', 'cn-language-rule.md');
  fs.mkdirSync(path.dirname(customRule), { recursive: true });
  fs.writeFileSync(customRule, ruleTemplates.CN_RULE_LEGACY_TEXT.replace(/\n/g, '\r\n'), 'utf8');
  ruleTemplates.syncCnLanguageRuleFile(true, customRule);
  assert.equal(fs.readFileSync(customRule, 'utf8'), ruleTemplates.CN_RULE_DEFAULT_TEXT);

  const userEditedCn = '---\ntrigger: always_on\n---\n# 自定义中文规则\n';
  fs.writeFileSync(customRule, userEditedCn, 'utf8');
  ruleTemplates.syncCnLanguageRuleFile(true, customRule);
  assert.equal(fs.readFileSync(customRule, 'utf8'), userEditedCn);

  // 5. P0-1 regression: detectInstallationDir static fast-path short-circuit & process cache + async parity
  {
    const fakeInstallDir = path.join(tmpDir, 'fake-antigravity-app');
    const fakeAsar = path.join(fakeInstallDir, 'resources', 'app.asar');
    fs.mkdirSync(path.dirname(fakeAsar), { recursive: true });
    fs.writeFileSync(fakeAsar, 'dummy-asar', 'utf8');

    const prevInstallEnv = process.env.ANTIGRAVITY_INSTALL_DIR;
    const prevHomeEnv = process.env.ANTIGRAVITY_HOME;
    try {
      process.env.ANTIGRAVITY_INSTALL_DIR = fakeInstallDir;
      delete process.env.ANTIGRAVITY_HOME;
      runtimeConfig._resetInstallDirCache();

      const t0 = performance.now();
      const detected1 = runtimeConfig.detectInstallationDir();
      const elapsed1 = performance.now() - t0;
      assert.equal(detected1, path.resolve(fakeInstallDir), '应优先命中静态候选目录并短路跳过注册表扫描');
      assert.ok(elapsed1 < 80, `静态路径短路耗时应极短 (<80ms)，实际 ${elapsed1.toFixed(1)}ms`);

      const detected2 = runtimeConfig.detectInstallationDir();
      assert.equal(detected2, detected1, '二次调用应命中进程级缓存');

      const detectedAsync = await runtimeConfig.detectInstallationDirAsync();
      assert.equal(detectedAsync, detected1, '异步版 detectInstallationDirAsync 应返回相同路径');

      // 切换环境变量必须自动失效缓存
      const fakeInstallDir2 = path.join(tmpDir, 'fake-antigravity-app-2');
      fs.mkdirSync(path.join(fakeInstallDir2, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(fakeInstallDir2, 'resources', 'app.asar'), 'dummy-asar-2', 'utf8');
      process.env.ANTIGRAVITY_INSTALL_DIR = fakeInstallDir2;
      assert.equal(runtimeConfig.detectInstallationDir(), path.resolve(fakeInstallDir2), '环境变量变更后必须刷新缓存');
    } finally {
      if (prevInstallEnv === undefined) delete process.env.ANTIGRAVITY_INSTALL_DIR;
      else process.env.ANTIGRAVITY_INSTALL_DIR = prevInstallEnv;
      if (prevHomeEnv === undefined) delete process.env.ANTIGRAVITY_HOME;
      else process.env.ANTIGRAVITY_HOME = prevHomeEnv;
      runtimeConfig._resetInstallDirCache();
    }
  }

  // 6. P0-1 regression: cn-core readState mtimeMs:size cache + writeState sync + clone isolation
  {
    const cacheDataDir = path.join(tmpDir, 'state-cache-dir');
    cnCore._resetInspectCache();
    cnCore.writeState({ enableFileReveal: false, cdpPort: 9333 }, cacheDataDir);
    const readsAfterWrite = cnCore._getInspectStats().stateReadCount;

    const r1 = cnCore.readState(cacheDataDir);
    assert.equal(r1.enableFileReveal, false);
    assert.equal(r1.cdpPort, 9333);
    assert.equal(cnCore._getInspectStats().stateReadCount, readsAfterWrite, 'writeState 更新缓存后 readState 不应重复读盘');

    // 修改返回值不得污染内部缓存
    r1.enableFileReveal = true;
    r1.cdpPort = 1234;
    const r2 = cnCore.readState(cacheDataDir);
    assert.equal(r2.enableFileReveal, false, 'readState 返回副本必须与缓存隔离');
    assert.equal(r2.cdpPort, 9333);
    assert.equal(cnCore._getInspectStats().stateReadCount, readsAfterWrite, '重复 readState 必须命中 mtimeMs:size 缓存');

    // 外部直接修改磁盘 state.json 必须触发缓存失效重读
    const stateFile = path.join(cacheDataDir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ enableFileReveal: true, cdpPort: 9444, autoChineseTitle: false }, null, 2) + '\n', 'utf8');
    const r3 = cnCore.readState(cacheDataDir);
    assert.equal(r3.enableFileReveal, true);
    assert.equal(r3.cdpPort, 9444);
    assert.equal(r3.autoChineseTitle, false);
    assert.equal(cnCore._getInspectStats().stateReadCount, readsAfterWrite + 1, '外部写盘变更后必须重读一次');

    // 再次读取应重新命中缓存
    const r4 = cnCore.readState(cacheDataDir);
    assert.equal(r4.cdpPort, 9444);
    assert.equal(cnCore._getInspectStats().stateReadCount, readsAfterWrite + 1, '重读后应再次命中缓存');

    // 删除 state.json 后必须回落默认状态
    fs.unlinkSync(stateFile);
    const r5 = cnCore.readState(cacheDataDir);
    assert.equal(r5.enableFileReveal, true);
    assert.equal(r5.cdpPort, 0);
  }

  // 7. runtime-config getPluginVersion customRoot mtime cache & explicit fallback
  {
    const customRoot = path.join(tmpDir, 'custom-plugin-root');
    fs.mkdirSync(customRoot, { recursive: true });
    const pkgPath = path.join(customRoot, 'plugin.json');
    fs.writeFileSync(pkgPath, JSON.stringify({ version: '2.3.16' }), 'utf8');
    assert.equal(runtimeConfig.getPluginVersion(customRoot), '2.3.16');
    assert.equal(runtimeConfig.getPluginVersion(customRoot), '2.3.16');
    fs.writeFileSync(pkgPath, JSON.stringify({ version: '2.3.17-beta.1' }), 'utf8');
    assert.equal(runtimeConfig.getPluginVersion(customRoot), '2.3.17-beta.1', 'plugin.json 变更后缓存必须自动刷新');
    assert.equal(runtimeConfig.getPluginVersion(path.join(tmpDir, 'nonexistent-root'), { fallback: '' }), '');
  }

  console.log('ALL SSOT & ATOMIC-FS TESTS PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT } from './_helpers.mjs';
import { extractZipSafe } from '../lib/self-updater.mjs';
import { cleanBrainCacheAsync } from '../lib/brain-cleaner.mjs';

const require = createRequire(import.meta.url);
const winProcess = require(path.join(PLUGIN_ROOT, 'lib/win-process.cjs'));
const cdpLauncher = require(path.join(PLUGIN_ROOT, 'lib/cdp-launcher.cjs'));

// 1. win-process quoting, injection defense & safe env passing
{
  assert.equal(winProcess.quoteWindowsArg('simple'), 'simple');
  assert.equal(winProcess.quoteWindowsArg('C:\\Program Files\\Node\\node.exe'), '"C:\\Program Files\\Node\\node.exe"');
  assert.equal(winProcess.quoteWindowsArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(winProcess.quoteWindowsArg('a"b'), '"a\\"b"');
  assert.throws(() => winProcess.quoteWindowsArg("line1\n'@; calc.exe"), /非法控制字符/);
  assert.throws(() => winProcess.quoteWindowsArg('null\0byte'), /非法控制字符/);

  const cmd = winProcess.buildWindowsCommandLine('C:\\Program Files\\nodejs\\node.exe', [
    'E:\\path with spaces\\script.cjs',
    '--flag',
    'value"quoted',
  ]);
  assert.ok(cmd.startsWith('"C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(cmd.includes('"E:\\path with spaces\\script.cjs"'));

  const b64 = winProcess.encodePsUtf8Base64("payload\n'@; Remove-Item -Recurse");
  assert.match(b64, /^[A-Za-z0-9+/=]+$/);

  if (process.platform === 'win32') {
    const hostile = "safe_prefix\n'@\nWrite-Output INJECTED\n$x=@'\nsafe_suffix";
    process.env.KUPA_PS_LEAKED = 'should_be_stripped';
    try {
      const out = winProcess.runWindowsPowerShell(
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $r = [PSCustomObject]@{ v = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$env:KUPA_PS_TEST)); n = [string]$env:KUPA_PS_NULL; leaked = [string]$env:KUPA_PS_LEAKED }; ConvertTo-Json -InputObject $r -Compress',
        { envVars: { KUPA_PS_TEST: hostile, KUPA_PS_NULL: null } }
      );
      const parsed = JSON.parse(out);
      assert.equal(Buffer.from(parsed.v, 'base64').toString('utf8'), hostile, '通过环境变量传参绝不触发 Here-String 注入');
      assert.equal(parsed.n, '', 'null envVars 必须归一化为空串而非 "null"');
      assert.equal(parsed.leaked, '', '父进程残留的 KUPA_PS_* 环境变量必须被剥离');
    } finally {
      delete process.env.KUPA_PS_LEAKED;
    }
  }
}

// 2. self-updater forbidden ZIP entry blacklist parity with install.ps1 / install.sh
{
  const buildMinimalStoreZip = (name, data = 'x') => {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(data, 'utf8');
    // Minimal CRC32 table
    let crc = 0xffffffff;
    for (let i = 0; i < rawBuf.length; i++) {
      crc ^= rawBuf[i];
      for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    crc = (crc ^ 0xffffffff) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(rawBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(rawBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);

    const local = Buffer.concat([lfh, nameBuf, rawBuf]);
    const cd = Buffer.concat([cdh, nameBuf]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(local.length, 16);
    return Buffer.concat([local, cd, eocd]);
  };

  const tmpDest = mkdtempSync(path.join(tmpdir(), 'kupa-sec-zip-'));
  try {
    for (const forbidden of [
      'scripts/',
      'scripts/evil.mjs',
      'rules/AGENTS.md',
      'agents/kupadesk.md',
      '.git',
      '.git/config',
      'node_modules/',
      'node_modules/pkg/index.js',
      'certs/root.pem',
      'secrets/private.key',
    ]) {
      assert.throws(
        () => extractZipSafe(buildMinimalStoreZip(forbidden), tmpDest),
        /禁止条目/,
        `必须拦截禁止 ZIP 条目: ${forbidden}`
      );
    }
    for (const unsafeNtfs of [
      'rules/AGENTS.md.',
      'rules/AGENTS.md ',
      'rules/AGENTS.md::$DATA',
      'certs/a.pem.',
      'secrets/a.key::$DATA',
    ]) {
      assert.throws(
        () => extractZipSafe(buildMinimalStoreZip(unsafeNtfs), tmpDest),
        /不安全的路径/,
        `必须拦截 NTFS 规范化绕过条目: ${unsafeNtfs}`
      );
    }
  } finally {
    rmSync(tmpDest, { recursive: true, force: true });
  }
}

// 3. cleanBrainCacheAsync requireScanToken enforces non-empty preview manifest lock
{
  await assert.rejects(
    () => cleanBrainCacheAsync({ requireScanToken: true, dryRun: false, scanToken: '' }),
    /缺少有效预览令牌/
  );
  // dryRun without token remains allowed
  const dryRes = await cleanBrainCacheAsync({
    requireScanToken: true,
    dryRun: true,
    scanToken: '',
    brainDir: path.join(tmpdir(), 'nonexistent-kupa-brain-dir-999'),
  });
  assert.equal(dryRes.ok, true);
}

// 4. P0-3 & P2 regression: win-process fixed-path-first + 300s negative cache & cdp-launcher async APIs
{
  assert.equal(winProcess.NODE_EXE_CACHE_TTL_MS, 300_000, 'Node 路径正/负缓存 TTL 必须为 300s');
  const winProcSrc = readFileSync(path.join(PLUGIN_ROOT, 'lib/win-process.cjs'), 'utf8');
  assert.ok(
    winProcSrc.indexOf('const fixedCandidates') < winProcSrc.indexOf("'where.exe'"),
    'resolveRealNodeExecutable 必须先查固定常见路径再回退 where.exe'
  );
  assert.equal(typeof winProcess.spawnDetachedNodeScriptAsync, 'function');

  assert.equal(typeof cdpLauncher.configureShortcutsAsync, 'function');
  assert.equal(typeof cdpLauncher.restoreShortcutsAsync, 'function');
  assert.equal(typeof cdpLauncher.restartInCdpModeAsync, 'function');
  assert.equal(typeof cdpLauncher.configureShortcuts, 'function');
  assert.equal(typeof cdpLauncher.restoreShortcuts, 'function');
  assert.equal(typeof cdpLauncher.restartInCdpMode, 'function');

  if (process.platform === 'win32') {
    const tmpScRoot = mkdtempSync(path.join(tmpdir(), 'kupa-async-sc-'));
    const fakeInstall = path.join(tmpScRoot, 'app');
    const fakeExe = path.join(fakeInstall, 'Antigravity.exe');
    const fakeAsar = path.join(fakeInstall, 'resources', 'app.asar');
    const fakeDesktop = path.join(tmpScRoot, 'Desktop');
    const fakePrograms = path.join(tmpScRoot, 'Programs');
    const ledgerPath = path.join(tmpScRoot, 'ledger.json');
    mkdirSync(path.dirname(fakeAsar), { recursive: true });
    mkdirSync(fakeDesktop, { recursive: true });
    mkdirSync(fakePrograms, { recursive: true });
    writeFileSync(fakeExe, 'stub-exe', 'utf8');
    writeFileSync(fakeAsar, 'stub-asar', 'utf8');

    try {
      const customDirs = { desktopDir: fakeDesktop, programsDir: fakePrograms };
      const officialLnk = path.join(fakeDesktop, 'Antigravity.lnk');
      const dedicatedDesktopLnk = path.join(fakeDesktop, 'Antigravity (Kupa CN).lnk');

      // 预置一个带用户自定义参数的官方快捷方式，验证异步配置记录账本与精准还原
      await winProcess.runWindowsPowerShellAsync(
        [
          "$ProgressPreference = 'SilentlyContinue'",
          '$ws = New-Object -ComObject WScript.Shell',
          '$sc = $ws.CreateShortcut([string]$env:KUPA_PS_LNK)',
          '$sc.TargetPath = [string]$env:KUPA_PS_EXE',
          '$sc.Arguments = "--user-custom-flag"',
          '$sc.Save()',
        ].join('\n'),
        { envVars: { KUPA_PS_LNK: officialLnk, KUPA_PS_EXE: fakeExe } }
      );

      // 4a: restartInCdpModeAsync dryRun + configureShortcuts 必须零副作用
      const dryAsync = await cdpLauncher.restartInCdpModeAsync({
        installDir: fakeInstall,
        dryRun: true,
        configureShortcuts: true,
        customDirs,
        ledgerPath,
      });
      assert.equal(dryAsync.ok, true);
      assert.equal(dryAsync.dryRun, true);
      assert.equal(dryAsync.wouldConfigureShortcuts, true);
      assert.equal(existsSync(dedicatedDesktopLnk), false, 'dryRun 绝不能创建快捷方式');

      // 4b: configureShortcutsAsync 单次异步 PS 应完成修改官方 + 创建专用 + 返回最新完整 status
      const cfgRes = await cdpLauncher.configureShortcutsAsync({
        installDir: fakeInstall,
        createDedicated: true,
        customDirs,
        ledgerPath,
      });
      assert.equal(cfgRes.ok, true);
      assert.equal(cfgRes.status.supported, true);
      assert.equal(cfgRes.status.officialConfigured, true);
      assert.equal(cfgRes.status.dedicatedConfigured, true);
      assert.equal(cfgRes.status.anyConfigured, true);
      assert.equal(existsSync(dedicatedDesktopLnk), true);
      const desktopOfficialAfterCfg = cfgRes.status.shortcuts.find((s) => s.id === 'desktop-official');
      assert.ok(desktopOfficialAfterCfg?.arguments.includes('--user-custom-flag'));
      assert.ok(desktopOfficialAfterCfg?.arguments.includes('--remote-debugging-port=0'));

      // 验证账本准确保存了用户原参数
      const savedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const officialRec = Object.values(savedLedger.modifiedOfficial)[0];
      assert.equal(officialRec?.originalArgs, '--user-custom-flag');

      // 4c: restoreShortcutsAsync 单次异步 PS 应还原官方原参数、删除专用快捷方式并返回最新 status
      const restRes = await cdpLauncher.restoreShortcutsAsync({
        installDir: fakeInstall,
        customDirs,
        ledgerPath,
      });
      assert.equal(restRes.ok, true);
      assert.equal(restRes.status.anyConfigured, false);
      assert.equal(restRes.status.officialConfigured, false);
      assert.equal(restRes.status.dedicatedConfigured, false);
      assert.equal(existsSync(dedicatedDesktopLnk), false);
      const desktopOfficialAfterRest = restRes.status.shortcuts.find((s) => s.id === 'desktop-official');
      assert.equal(desktopOfficialAfterRest?.arguments, '--user-custom-flag', '还原后必须精确保留用户原有启动参数');
    } finally {
      rmSync(tmpScRoot, { recursive: true, force: true });
    }
  }
}

// 5. Read-only ASAR package.json version parser (zero patching/writing code)
{
  const tmpAsarDir = mkdtempSync(path.join(tmpdir(), 'kupa-asar-ro-'));
  try {
    const pkgBytes = Buffer.from(JSON.stringify({ name: 'antigravity', version: '2.38.0' }), 'utf8');
    const headerJson = Buffer.from(JSON.stringify({ files: { 'package.json': { size: pkgBytes.length, offset: '0' } } }), 'utf8');
    const alignedLen = (headerJson.length + 3) & ~3;
    const headerPayloadSize = 4 + alignedLen;
    const headerBuf = Buffer.alloc(4 + headerPayloadSize);
    headerBuf.writeUInt32LE(headerPayloadSize, 0);
    headerBuf.writeUInt32LE(headerJson.length, 4);
    headerJson.copy(headerBuf, 8);
    const sizeBuf = Buffer.alloc(8);
    sizeBuf.writeUInt32LE(4, 0);
    sizeBuf.writeUInt32LE(headerBuf.length, 4);
    const fakeAsar = path.join(tmpAsarDir, 'app.asar');
    writeFileSync(fakeAsar, Buffer.concat([sizeBuf, headerBuf, pkgBytes]));
    assert.equal(winProcess.readAsarPackageVersion(fakeAsar), '2.38.0', '只读 ASAR 解析器必须准确读取 package.json version');
    assert.equal(winProcess.readAsarPackageVersion(path.join(tmpAsarDir, 'missing.asar')), '', '缺失文件应安全返回空串');
  } finally {
    rmSync(tmpAsarDir, { recursive: true, force: true });
  }
}

console.log('ALL BATCH 3 SECURITY & PROCESS TESTS PASSED!');

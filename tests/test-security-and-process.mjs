import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT } from './_helpers.mjs';
import { extractZipSafe } from '../lib/self-updater.mjs';
import { cleanBrainCache } from '../lib/workspace-tools.mjs';

const require = createRequire(import.meta.url);
const winProcess = require(path.join(PLUGIN_ROOT, 'lib/win-process.cjs'));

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

// 3. cleanBrainCache requireScanToken enforces non-empty preview manifest lock
{
  assert.throws(
    () => cleanBrainCache({ requireScanToken: true, dryRun: false, scanToken: '' }),
    /缺少有效预览令牌/
  );
  // dryRun without token remains allowed
  const dryRes = cleanBrainCache({ requireScanToken: true, dryRun: true, scanToken: '', brainDir: path.join(tmpdir(), 'nonexistent-kupa-brain-dir-999') });
  assert.equal(dryRes.ok, true);
}

console.log('ALL BATCH 3 SECURITY & PROCESS TESTS PASSED!');

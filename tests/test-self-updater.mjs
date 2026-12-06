import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import {
  compareSemver,
  createSelfUpdater,
  extractZipSafe,
  parseSemver,
  validateReleaseManifest,
  validateTrustedUrl,
} from '../lib/self-updater.mjs';

// ---------------------------------------------------------------------------
// Minimal ZIP builder for testing STORE, DEFLATE, CRC tampering, ZipSlip, symlinks
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const method = entry.method === 8 ? 8 : 0;
    const compBuf = method === 8 ? deflateRawSync(rawBuf) : rawBuf;
    const crc = entry.corruptCrc ? (crc32(rawBuf) ^ 0xdeadbeef) >>> 0 : crc32(rawBuf);
    const extAttrs = Number.isInteger(entry.externalAttrs) ? entry.externalAttrs : 0;
    const verMadeBy = entry.versionMadeBy ?? (extAttrs ? 0x031e : 0x0014);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([lfh, nameBuf, compBuf]);
    localParts.push(localChunk);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(verMadeBy, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(extAttrs >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(Buffer.concat([cdh, nameBuf]));
    offset += localChunk.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// ---------------------------------------------------------------------------
// Test 1: Semver parsing & comparison
// ---------------------------------------------------------------------------
{
  assert.equal(parseSemver('v2.3.0')?.normalized, '2.3.0');
  assert.equal(parseSemver('2.3.0-beta.1')?.normalized, '2.3.0-beta.1');
  assert.equal(parseSemver('not-a-ver'), null);

  assert.equal(compareSemver('2.3.0', '2.2.10'), 1);
  assert.equal(compareSemver('2.2.10', '2.3.0'), -1);
  assert.equal(compareSemver('v2.3.0', '2.3.0'), 0);
  assert.equal(compareSemver('2.3.0', '2.3.0-rc.1'), 1);
  assert.equal(compareSemver('2.3.0-beta.2', '2.3.0-beta.10'), -1);
  assert.equal(compareSemver('3.0.0', '2.99.99'), 1);
  console.log('Test 1 (Semver 解析与比较) PASSED');
}

// ---------------------------------------------------------------------------
// Test 2: Trusted URL & Manifest allowlist validation
// ---------------------------------------------------------------------------
{
  assert.ok(validateTrustedUrl('https://github.com/kupakupar/kupa-cn-toolkit/releases/latest/download/manifest.json'));
  assert.ok(validateTrustedUrl('https://github.com/kupakupar/kupa-cn-toolkit/releases/download/v2.3.0/kupa-cn-toolkit-v2.3.0.zip'));
  assert.ok(validateTrustedUrl('https://objects.githubusercontent.com/github-production-release-asset-2e65be/abc'));
  assert.ok(validateTrustedUrl('https://release-assets.githubusercontent.com/github-production-release-asset/xyz'));

  assert.throws(() => validateTrustedUrl('http://github.com/kupakupar/kupa-cn-toolkit/releases/latest/download/manifest.json'), /HTTPS/);
  assert.throws(() => validateTrustedUrl('https://evil.example.com/manifest.json'), /白名单/);
  assert.throws(() => validateTrustedUrl('https://github.com/attacker/other-repo/releases/download/v9.9.9/evil.zip'), /非本仓库 Release 路径/);
  assert.throws(() => validateTrustedUrl('https://user:pass@github.com/kupakupar/kupa-cn-toolkit/releases/latest'), /认证凭据/);

  const validSha = 'a'.repeat(64);
  const m = validateReleaseManifest({
    version: '2.4.0',
    tag: 'v2.4.0',
    downloadUrl: 'https://github.com/kupakupar/kupa-cn-toolkit/releases/download/v2.4.0/kupa-cn-toolkit-v2.4.0.zip',
    sha256: validSha,
    size: 12345,
    changelog: '新增内置更新检测',
  });
  assert.equal(m.version, '2.4.0');
  assert.equal(m.sha256, validSha);

  assert.throws(() => validateReleaseManifest({ version: 'bad', downloadUrl: 'https://github.com/kupakupar/kupa-cn-toolkit/releases/download/v1/a.zip', sha256: validSha }));
  assert.throws(() => validateReleaseManifest({ version: '2.4.0', downloadUrl: 'https://evil.com/a.zip', sha256: validSha }));
  assert.throws(() => validateReleaseManifest({ version: '2.4.0', downloadUrl: 'https://github.com/kupakupar/kupa-cn-toolkit/releases/download/v2.4.0/a.zip', sha256: 'short' }));
  console.log('Test 2 (HTTPS 白名单与清单校验) PASSED');
}

// ---------------------------------------------------------------------------
// Test 3: Pure-Node ZIP extraction security guards
// ---------------------------------------------------------------------------
{
  const tmpBase = mkdtempSync(join(tmpdir(), 'kupa-zip-test-'));
  try {
    // Valid STORE + DEFLATE
    const goodZip = buildTestZip([
      { name: 'plugin.json', data: '{"version":"2.4.0"}', method: 0 },
      { name: 'lib/hello.txt', data: '你好 Kupa CN Toolkit! '.repeat(50), method: 8 },
    ]);
    const goodDir = join(tmpBase, 'good');
    const res = extractZipSafe(goodZip, goodDir);
    assert.equal(res.fileCount, 2);
    assert.equal(readFileSync(join(goodDir, 'plugin.json'), 'utf8'), '{"version":"2.4.0"}');
    assert.equal(readFileSync(join(goodDir, 'lib/hello.txt'), 'utf8'), '你好 Kupa CN Toolkit! '.repeat(50));

    // ZipSlip rejected
    const slipZip = buildTestZip([{ name: '../escape.txt', data: 'pwned' }]);
    assert.throws(() => extractZipSafe(slipZip, join(tmpBase, 'slip')), /路径穿越/);

    const nestedSlipZip = buildTestZip([{ name: 'a/b/../../../escape.txt', data: 'pwned' }]);
    assert.throws(() => extractZipSafe(nestedSlipZip, join(tmpBase, 'slip2')), /路径穿越/);

    // Absolute path rejected
    const absZip = buildTestZip([{ name: '/etc/passwd', data: 'x' }]);
    assert.throws(() => extractZipSafe(absZip, join(tmpBase, 'abs')), /绝对路径/);

    const winAbsZip = buildTestZip([{ name: 'C:/Windows/evil.dll', data: 'x' }]);
    assert.throws(() => extractZipSafe(winAbsZip, join(tmpBase, 'winabs')), /绝对路径/);

    // Unix symlink rejected (0o120777 << 16)
    const symlinkZip = buildTestZip([{ name: 'link.txt', data: '/etc/passwd', externalAttrs: (0o120777 << 16) >>> 0 }]);
    assert.throws(() => extractZipSafe(symlinkZip, join(tmpBase, 'sym')), /符号链接/);

    // Corrupted CRC rejected
    const crcZip = buildTestZip([{ name: 'plugin.json', data: '{"version":"2.4.0"}', corruptCrc: true }]);
    assert.throws(() => extractZipSafe(crcZip, join(tmpBase, 'crc')), /CRC-32/);

    // Uncompressed size limit rejected
    const bigZip = buildTestZip([{ name: 'big.txt', data: 'A'.repeat(2048), method: 8 }]);
    assert.throws(() => extractZipSafe(bigZip, join(tmpBase, 'big'), { maxBytes: 1024 }), /上限/);

    console.log('Test 3 (纯 Node ZIP 安全解压防 ZipSlip/软链/CRC/解压炸弹) PASSED');
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Test 4: End-to-end updater flow with local mock GitHub Releases server
// ---------------------------------------------------------------------------
{
  const tmpBase = mkdtempSync(join(tmpdir(), 'kupa-upd-e2e-'));
  const pluginDir = join(tmpBase, 'plugin');
  mkdirSync(join(pluginDir, 'lib'), { recursive: true });
  mkdirSync(join(pluginDir, '.git'), { recursive: true });
  mkdirSync(join(pluginDir, 'node_modules'), { recursive: true });

  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'kupa-cn-toolkit', version: '2.3.0' }, null, 2));
  writeFileSync(join(pluginDir, 'lib', 'core.mjs'), 'export const VER = "2.3.0";\n');
  writeFileSync(join(pluginDir, 'lib', 'obsolete.mjs'), 'export const OLD = true;\n');
  writeFileSync(join(pluginDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(pluginDir, 'node_modules', 'keep.txt'), 'preserve-me');

  const validV240Zip = buildTestZip([
    { name: 'plugin.json', data: JSON.stringify({ name: 'kupa-cn-toolkit', version: '2.4.0' }, null, 2), method: 8 },
    { name: 'lib/core.mjs', data: 'export const VER = "2.4.0";\n', method: 8 },
    { name: 'lib/new-feature.mjs', data: 'export const NEW = 42;\n', method: 0 },
  ]);
  const validV240Sha = createHash('sha256').update(validV240Zip).digest('hex');

  const mismatchVerZip = buildTestZip([
    { name: 'plugin.json', data: JSON.stringify({ name: 'kupa-cn-toolkit', version: '2.3.9' }, null, 2), method: 0 },
  ]);
  const mismatchVerSha = createHash('sha256').update(mismatchVerZip).digest('hex');

  let mode = 'valid'; // 'valid' | 'bad-sha' | 'bad-size' | 'mismatch-ver' | 'evil-redirect'
  let manifestHits = 0;

  const server = http.createServer((req, res) => {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    if (req.url === '/manifest.json') {
      manifestHits++;
      if (mode === 'bad-sha') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '2.4.0',
          tag: 'v2.4.0',
          downloadUrl: `${base}/pkg.zip`,
          sha256: 'f'.repeat(64),
          size: validV240Zip.length,
          changelog: '测试篡改 SHA',
        }));
        return;
      }
      if (mode === 'bad-size') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '2.4.0',
          tag: 'v2.4.0',
          downloadUrl: `${base}/pkg.zip`,
          sha256: validV240Sha,
          size: validV240Zip.length + 10,
          changelog: '测试体积不符',
        }));
        return;
      }
      if (mode === 'mismatch-ver') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '2.4.0',
          tag: 'v2.4.0',
          downloadUrl: `${base}/mismatch.zip`,
          sha256: mismatchVerSha,
          size: mismatchVerZip.length,
          changelog: '测试版本不匹配',
        }));
        return;
      }
      if (mode === 'evil-redirect') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '2.4.0',
          tag: 'v2.4.0',
          downloadUrl: `${base}/redirect-evil`,
          sha256: validV240Sha,
          size: validV240Zip.length,
          changelog: '测试恶意跳转',
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '2.4.0',
        tag: 'v2.4.0',
        downloadUrl: `${base}/redirect-ok`,
        sha256: validV240Sha,
        size: validV240Zip.length,
        changelog: '新增内置自动更新检测与一键升级',
      }));
      return;
    }
    if (req.url === '/redirect-ok') {
      res.writeHead(302, { Location: `${base}/pkg.zip` });
      res.end();
      return;
    }
    if (req.url === '/redirect-evil') {
      res.writeHead(302, { Location: 'https://evil.attacker.invalid/malicious.zip' });
      res.end();
      return;
    }
    if (req.url === '/pkg.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(validV240Zip);
      return;
    }
    if (req.url === '/mismatch.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(mismatchVerZip);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  let syncRulesCalled = 0;
  try {
    const updater = createSelfUpdater({
      pluginRoot: pluginDir,
      runningVersion: '2.3.0',
      manifestUrl: `http://127.0.0.1:${port}/manifest.json`,
      allowHttpLoopback: true,
      checkTtlMs: 60_000,
      syncRulesFn: () => {
        syncRulesCalled++;
      },
    });

    // 4a: checkForUpdate detects v2.4.0 and caches within TTL
    const snap1 = await updater.checkForUpdate();
    assert.equal(snap1.hasUpdate, true);
    assert.equal(snap1.pendingRestart, false);
    assert.equal(snap1.latestVersion, '2.4.0');
    assert.equal(snap1.runningVersion, '2.3.0');
    assert.equal(manifestHits, 1);

    const snapCached = await updater.checkForUpdate();
    assert.equal(snapCached.latestVersion, '2.4.0');
    assert.equal(manifestHits, 1, 'TTL 内应命中缓存');

    await updater.checkForUpdate({ force: true });
    assert.equal(manifestHits, 2, 'force: true 应跳过缓存');

    // 4b: bad SHA-256 rejected without modifying pluginDir
    mode = 'bad-sha';
    await assert.rejects(() => updater.applyUpdate(), /SHA-256/);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '2.3.0');

    // 4c: bad size rejected
    mode = 'bad-size';
    await assert.rejects(() => updater.applyUpdate(), /体积校验失败/);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '2.3.0');

    // 4d: mismatched inner plugin.json version rejected
    mode = 'mismatch-ver';
    await assert.rejects(() => updater.applyUpdate(), /版本不匹配/);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '2.3.0');

    // 4e: redirect to untrusted external host rejected
    mode = 'evil-redirect';
    await assert.rejects(() => updater.applyUpdate(), /白名单/);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '2.3.0');

    // 4f: valid 302 redirect -> applyUpdate succeeds cleanly
    mode = 'valid';
    const applied = await updater.applyUpdate();
    assert.equal(applied.ok, true);
    assert.equal(applied.alreadyLatest, false);
    assert.equal(applied.version, '2.4.0');
    assert.equal(applied.pendingRestart, true);
    assert.equal(syncRulesCalled, 1, '更新完成后应重新同步用户规则开关');

    // Verify files updated, obsolete removed, .git and node_modules preserved
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '2.4.0');
    assert.equal(readFileSync(join(pluginDir, 'lib', 'core.mjs'), 'utf8'), 'export const VER = "2.4.0";\n');
    assert.equal(readFileSync(join(pluginDir, 'lib', 'new-feature.mjs'), 'utf8'), 'export const NEW = 42;\n');
    assert.equal(existsSync(join(pluginDir, 'lib', 'obsolete.mjs')), false, '旧版本遗留文件应被清理');
    assert.equal(readFileSync(join(pluginDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    assert.equal(readFileSync(join(pluginDir, 'node_modules', 'keep.txt'), 'utf8'), 'preserve-me');

    // Verify post-update snapshot flips hasUpdate=false & pendingRestart=true
    const afterSnap = updater.getSnapshot();
    assert.equal(afterSnap.hasUpdate, false, '已安装目标版本后不应再重复提示可升级');
    assert.equal(afterSnap.pendingRestart, true, '运行态仍为 2.3.0 时应标记待重启生效');
    assert.equal(afterSnap.runningVersion, '2.3.0');
    assert.equal(afterSnap.installedVersion, '2.4.0');

    // Re-calling applyUpdate returns alreadyLatest
    const secondApply = await updater.applyUpdate();
    assert.equal(secondApply.ok, true);
    assert.equal(secondApply.alreadyLatest, true);

    console.log('Test 4 (端到端检查/重定向校验/篡改拦截/原子更新与保留偏好) PASSED');
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Test 5: Atomic rollback when overlay fails midway
// ---------------------------------------------------------------------------
{
  const tmpBase = mkdtempSync(join(tmpdir(), 'kupa-upd-rollback-'));
  const pluginDir = join(tmpBase, 'plugin');
  mkdirSync(join(pluginDir, 'lib'), { recursive: true });
  // Create a directory at 'conflict' so copying a file named 'conflict' fails with EISDIR/EPERM
  mkdirSync(join(pluginDir, 'conflict'), { recursive: true });
  writeFileSync(join(pluginDir, 'conflict', 'nested.txt'), 'nested');
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ version: '2.3.0' }));
  writeFileSync(join(pluginDir, 'lib', 'a.txt'), 'original-a');

  // Craft a ZIP whose file list writes 'aaa.txt' first and then tries to overwrite directory 'conflict'
  const conflictZip = buildTestZip([
    { name: 'aaa.txt', data: 'should-be-rolled-back', method: 0 },
    { name: 'conflict', data: 'file-colliding-with-dir', method: 0 },
    { name: 'plugin.json', data: JSON.stringify({ version: '2.5.0' }), method: 0 },
  ]);
  const conflictSha = createHash('sha256').update(conflictZip).digest('hex');

  const server = http.createServer((req, res) => {
    const port = server.address().port;
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '2.5.0',
        tag: 'v2.5.0',
        downloadUrl: `http://127.0.0.1:${port}/conflict.zip`,
        sha256: conflictSha,
        size: conflictZip.length,
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(conflictZip);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const updater = createSelfUpdater({
      pluginRoot: pluginDir,
      runningVersion: '2.3.0',
      manifestUrl: `http://127.0.0.1:${port}/manifest.json`,
      allowHttpLoopback: true,
    });

    await assert.rejects(() => updater.applyUpdate());
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).version, '2.3.0', '失败回滚后 plugin.json 必须保持原版本');
    assert.equal(readFileSync(join(pluginDir, 'lib', 'a.txt'), 'utf8'), 'original-a', '原有文件必须完好无损');
    assert.equal(existsSync(join(pluginDir, 'aaa.txt')), false, '中途写入的新文件必须回滚清除');
    console.log('Test 5 (更新中途失败自动完整回滚) PASSED');
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Test 6: readDiskVersion reuses runtime-config mtime cache & safe fallback
// ---------------------------------------------------------------------------
{
  const tmpBase = mkdtempSync(join(tmpdir(), 'kupa-upd-cache-'));
  const pluginDir = join(tmpBase, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  const pkgPath = join(pluginDir, 'plugin.json');
  writeFileSync(pkgPath, JSON.stringify({ version: '2.3.15' }), 'utf8');

  try {
    const updater = createSelfUpdater({
      pluginRoot: pluginDir,
      runningVersion: '2.3.15',
    });

    assert.equal(updater.getSnapshot().installedVersion, '2.3.15');
    assert.equal(updater.getSnapshot().pendingRestart, false);

    // 外部更新磁盘上的 plugin.json（显式推进 mtime 避免 Windows NTFS 15.6ms 时钟粒度同毫秒等长撞车）
    writeFileSync(pkgPath, JSON.stringify({ version: '2.3.16' }), 'utf8');
    const bumped = new Date(Date.now() + 2000);
    utimesSync(pkgPath, bumped, bumped);
    const afterDiskEdit = updater.getSnapshot();
    assert.equal(afterDiskEdit.installedVersion, '2.3.16');
    assert.equal(afterDiskEdit.pendingRestart, true);

    // plugin.json 暂时缺失时，应回落 bootedVersion 而非误报 '0.0.0'
    rmSync(pkgPath, { force: true });
    const afterMissing = updater.getSnapshot();
    assert.equal(afterMissing.installedVersion, '2.3.15', 'plugin.json 缺失时应安全回落 bootedVersion');
    assert.equal(afterMissing.pendingRestart, false);
    console.log('Test 6 (readDiskVersion 复用 mtime 缓存与缺失安全回落) PASSED');
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

console.log('ALL SELF-UPDATER TESTS PASSED');

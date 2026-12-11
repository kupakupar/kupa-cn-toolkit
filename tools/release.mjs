#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Repo-Native Whitelist Release Packager
 *
 * Packages ONLY the explicit runtime whitelist (never tests/, scripts/, docs/,
 * root package.json, .git/, or .github/) so Release ZIPs remain 100% compatible
 * with already-shipped install.ps1 / install.sh and self-updater.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractZipSafe } from '../lib/self-updater.mjs';
import { buildZipBuffer } from '../lib/zip-codec.mjs';
import { collectRuntimeFiles } from './check-architecture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DRY_RUN = process.argv.includes('--dry-run');
const SYNC_MANIFEST = process.argv.includes('--sync-manifest');
const outDirIdx = process.argv.indexOf('--out-dir');
const OUT_DIR = outDirIdx >= 0 && process.argv[outDirIdx + 1] ? path.resolve(process.argv[outDirIdx + 1]) : '';
const RELEASE_AUX_ASSETS = ['manifest.json', 'install.ps1', 'install.sh', 'install.cmd'];

const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
const version = String(plugin.version || '');
assert.match(version, /^\d+\.\d+\.\d+$/, `Invalid plugin.json version: ${version}`);

const runtimeFiles = collectRuntimeFiles(REPO_ROOT);
const zipEntries = runtimeFiles.map((f) => ({
  name: f.relPath,
  data: fs.readFileSync(f.full),
}));

// Enforce strict exclusion of engineering dirs from Release ZIP
for (const e of zipEntries) {
  assert.ok(!/^(?:scripts|tools|tests|docs|\.git|\.github)\//i.test(e.name), `工程目录混入发布包: ${e.name}`);
  assert.ok(e.name !== 'package.json', '根 package.json 禁止混入发布包');
}

const zipBuf = buildZipBuffer(zipEntries);
const sha256 = createHash('sha256').update(zipBuf).digest('hex');

const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), 'kupa-release-dry-'));
try {
  const zipPath = path.join(tmpStage, `kupa-cn-toolkit-v${version}.zip`);
  const extractDir = path.join(tmpStage, 'extracted');
  fs.writeFileSync(zipPath, zipBuf);

  if (process.platform === 'win32') {
    const ps1Path = path.join(REPO_ROOT, 'install.ps1');
    const checkCmd = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
      '$errs = $null',
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$null, [ref]$errs)`,
      "if ($errs -and $errs.Count -gt 0) { throw ('install.ps1 AST error: ' + ($errs | Out-String)) }",
    ].join('; ');
    execFileSync('powershell', ['-NoProfile', '-Command', checkCmd], { encoding: 'utf8' });
  }

  // 跨平台真实自更新安全解压自检（覆盖 600 条目上限、禁用路径黑名单、Zip-Slip、CRC-32 与尾字符检查）
  const selfUpdaterExtractDir = path.join(tmpStage, 'self-updater-extracted');
  const extracted = extractZipSafe(zipBuf, selfUpdaterExtractDir);
  const extractedCount = Array.isArray(extracted?.files) ? extracted.files.length : Number(extracted?.fileCount ?? extracted);
  assert.equal(extractedCount, zipEntries.length, `self-updater 解压文件数不匹配: ${extractedCount} vs ${zipEntries.length}`);
  assert.ok(fs.existsSync(path.join(selfUpdaterExtractDir, 'plugin.json')), 'self-updater 解压产物缺少 plugin.json');

  const installSh = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf8');
  assert.ok(!installSh.includes('\r'), 'install.sh 不得包含 CRLF');

  if (SYNC_MANIFEST && !DRY_RUN) {
    const manifestPath = path.join(REPO_ROOT, 'manifest.json');
    const curManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const nextManifest = {
      ...curManifest,
      version,
      tag: `v${version}`,
      publishedAt: new Date().toISOString(),
      downloadUrl: `https://github.com/kupakupar/kupa-cn-toolkit/releases/download/v${version}/kupa-cn-toolkit-v${version}.zip`,
      sha256,
      size: zipBuf.length,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');
  }

  let releaseAssets = [];
  if (!DRY_RUN && OUT_DIR) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const outZip = path.join(OUT_DIR, `kupa-cn-toolkit-v${version}.zip`);
    const outSums = path.join(OUT_DIR, 'SHA256SUMS.txt');
    fs.writeFileSync(outZip, zipBuf);
    fs.writeFileSync(outSums, `${sha256}  kupa-cn-toolkit-v${version}.zip\n`, 'utf8');
    releaseAssets = [`kupa-cn-toolkit-v${version}.zip`, 'SHA256SUMS.txt'];

    // 一并输出并强校验其余 4 个 GitHub Release 必需资产，杜绝漏传 manifest.json 导致在线检查更新 404
    const manifestObj = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
    assert.equal(manifestObj.version, version, `manifest.json version (${manifestObj.version}) 与 plugin.json (${version}) 不一致`);
    assert.equal(manifestObj.tag, `v${version}`, `manifest.json tag (${manifestObj.tag}) 不一致`);
    assert.equal(manifestObj.sha256, sha256, `manifest.json sha256 与构建产物不一致（可加 --sync-manifest 自动同步）`);
    assert.equal(Number(manifestObj.size), zipBuf.length, `manifest.json size (${manifestObj.size}) 与构建产物 (${zipBuf.length}) 不一致`);

    for (const aux of RELEASE_AUX_ASSETS) {
      const src = path.join(REPO_ROOT, aux);
      assert.ok(fs.existsSync(src), `缺少 Release 必需资产: ${aux}`);
      fs.copyFileSync(src, path.join(OUT_DIR, aux));
      releaseAssets.push(aux);
    }
  }

  console.log(
    JSON.stringify(
      {
        mode: DRY_RUN ? 'dry-run' : OUT_DIR ? 'package' : 'stage',
        version,
        fileCount: zipEntries.length,
        zipBytes: zipBuf.length,
        sha256,
        selfUpdaterVerified: true,
        ...(OUT_DIR && !DRY_RUN ? { outDir: OUT_DIR, assets: releaseAssets } : {}),
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tmpStage, { recursive: true, force: true });
}

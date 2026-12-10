#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Dev-Only Antigravity app.asar UI Dictionary Diff Helper
 *
 * Strictly excluded from Release ZIP (lives under tools/).
 * Scans local Antigravity resources/app.asar renderer bundles (read-only) to surface
 * candidate English UI labels/placeholders/descriptions not yet covered by
 * vendor/antigravity-desktop-cn/dicts/*.json.
 *
 * Usage:
 *   node tools/diff-dict-asar.mjs [--asar <path>] [--extra <file-or-dir>] [--limit 80] [--min-hits 1] [--json]
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const runtimeConfig = require(path.join(REPO_ROOT, 'lib', 'runtime-config.cjs'));
const winProcess = require(path.join(REPO_ROOT, 'lib', 'win-process.cjs'));

function parseArgs(argv) {
  const opts = { asar: '', extra: [], limit: 80, minHits: 1, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--asar' && argv[i + 1]) opts.asar = path.resolve(argv[++i]);
    else if (a === '--extra' && argv[i + 1]) opts.extra.push(path.resolve(argv[++i]));
    else if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Number.parseInt(argv[++i], 10) || 80);
    else if (a === '--min-hits' && argv[i + 1]) opts.minHits = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
  }
  return opts;
}

function readAsarHeader(fd) {
  const pre = Buffer.alloc(16);
  if (fs.readSync(fd, pre, 0, 16, 0) < 16) {
    throw new Error('app.asar 头部不完整');
  }
  const headerPickleSize = pre.readUInt32LE(4);
  const jsonLen = pre.readUInt32LE(12);
  if (!jsonLen || jsonLen > 64 * 1024 * 1024) {
    throw new Error(`app.asar 头部长度异常: ${jsonLen}`);
  }
  const jsonBuf = Buffer.alloc(jsonLen);
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
  const header = JSON.parse(jsonBuf.toString('utf8'));
  const dataBase = 8 + headerPickleSize;
  return { header, dataBase };
}

function collectAsarFiles(node, prefix = '', out = []) {
  if (!node || typeof node !== 'object' || !node.files) return out;
  for (const [name, entry] of Object.entries(node.files)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry && entry.files) {
      collectAsarFiles(entry, rel, out);
    } else if (entry && !entry.unpacked && Number.isFinite(Number(entry.size)) && entry.offset !== undefined) {
      out.push({ rel, size: Number(entry.size), offset: Number(entry.offset) });
    }
  }
  return out;
}

function loadExistingDictKeys() {
  const dictsDir = path.join(REPO_ROOT, 'vendor', 'antigravity-desktop-cn', 'dicts');
  const exact = new Set();
  const lower = new Set();
  for (const name of fs.readdirSync(dictsDir)) {
    if (!name.endsWith('.json')) continue;
    const raw = JSON.parse(fs.readFileSync(path.join(dictsDir, name), 'utf8'));
    const walk = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') {
          exact.add(k);
          lower.add(k.toLowerCase());
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          walk(v);
        }
      }
    };
    walk(raw);
  }
  return { exact, lower };
}

function isLikelyUiLabel(str) {
  const s = String(str || '').trim();
  if (s.length < 3 || s.length > 64) return false;
  if (!/^[A-Z]/.test(s)) return false;
  if (!/[a-z]{2,}/.test(s)) return false;
  if (/[\r\n\t\\]|https?:\/\/|[{}[\]$=@#<>|*^~`]|::|__|\/[a-z]/i.test(s)) return false;
  if (/^(?:Arial|Helvetica|Segoe|Roboto|Inter|Monospace|Microsoft|Apple|Chrome|Electron|Windows|Linux|MacOS|UTF|HTTP|JSON|HTML|CSS|SVG|PNG|JPEG|Error|TypeError|RangeError|SyntaxError|ReferenceError|Promise|Object|Array|String|Number|Boolean|Function|Symbol|Uint\d+|Int\d+|Float\d+)/.test(s)) {
    return false;
  }
  // Reject PascalCase code identifiers without spaces unless common short UI words
  const words = s.split(/\s+/);
  if (words.length === 1 && /[a-z][A-Z]/.test(s)) return false;
  if (words.length > 9) return false;
  // Require mostly ASCII printable UI characters
  if (!/^[A-Za-z0-9\s.,:;!?'"()&+\-/–—…]+$/.test(s)) return false;
  return true;
}

function extractCandidatesFromJs(src, counts, sources, relPath) {
  // Match high-signal React/UI string props: label/title/placeholder/aria-label/description/tooltip/children
  const PROP_RE =
    /(?:["']?(?:label|title|placeholder|aria-label|ariaLabel|description|tooltip|heading|subtitle|emptyText|buttonText|confirmText|cancelText|children)["']?\s*:\s*)(?:"([^"\\]{3,64})"|'([^'\\]{3,64})')/g;
  for (const m of src.matchAll(PROP_RE)) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (!isLikelyUiLabel(val)) continue;
    counts.set(val, (counts.get(val) || 0) + 1);
    if (!sources.has(val)) sources.set(val, relPath);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let asarPath = opts.asar;
  if (!asarPath) {
    const installDir = runtimeConfig.detectInstallationDir();
    const resourcesDir = runtimeConfig.resolveResourcesDir(installDir);
    asarPath = path.join(resourcesDir, 'app.asar');
  }
  if (!asarPath || !fs.existsSync(asarPath)) {
    console.error(`未找到 app.asar: ${asarPath || '(未自动探测到安装目录)'}`);
    process.exit(1);
  }

  const clientVersion = winProcess.readAsarPackageVersion(asarPath) || 'unknown';
  const existing = loadExistingDictKeys();

  const fd = fs.openSync(asarPath, 'r');
  let scannedBundles = 0;
  let scannedBytes = 0;
  const counts = new Map();
  const sources = new Map();

  try {
    const { header, dataBase } = readAsarHeader(fd);
    const allFiles = collectAsarFiles(header);
    const uiBundles = allFiles.filter((f) => {
      if (!/\.m?js$/i.test(f.rel)) return false;
      if (f.size < 4096 || f.size > 40 * 1024 * 1024) return false;
      if (/(?:^|\/)(?:node_modules|extensions|test|tests|locales?)\//i.test(f.rel)) return false;
      return /(?:workbench|renderer|webview|out\/vs|dist\/|assets\/|app\/|hub|cascade|settings)/i.test(f.rel);
    });

    for (const f of uiBundles) {
      const buf = Buffer.alloc(f.size);
      fs.readSync(fd, buf, 0, f.size, dataBase + f.offset);
      scannedBundles += 1;
      scannedBytes += f.size;
      extractCandidatesFromJs(buf.toString('utf8'), counts, sources, f.rel);
    }
  } finally {
    fs.closeSync(fd);
  }

  const scanExtraPath = (targetPath) => {
    if (!fs.existsSync(targetPath)) return;
    const st = fs.statSync(targetPath);
    if (st.isDirectory()) {
      for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
        scanExtraPath(path.join(targetPath, ent.name));
      }
      return;
    }
    if (!st.isFile() || !/\.(?:m?js|cjs|html|jsx|tsx)$/i.test(targetPath) || st.size > 40 * 1024 * 1024) return;
    const text = fs.readFileSync(targetPath, 'utf8');
    scannedBundles += 1;
    scannedBytes += st.size;
    extractCandidatesFromJs(text, counts, sources, path.basename(targetPath));
  };
  for (const extraTarget of opts.extra) scanExtraPath(extraTarget);

  const missing = [];
  let coveredCount = 0;
  for (const [text, hits] of counts.entries()) {
    if (existing.exact.has(text) || existing.lower.has(text.toLowerCase())) {
      coveredCount += 1;
      continue;
    }
    if (hits < opts.minHits) continue;
    missing.push({ text, hits, source: sources.get(text) || '' });
  }
  missing.sort((a, b) => b.hits - a.hits || a.text.localeCompare(b.text));

  const payload = {
    clientVersion,
    asarPath,
    existingDictKeys: existing.exact.size,
    scannedBundles,
    scannedMB: Number((scannedBytes / (1024 * 1024)).toFixed(2)),
    extractedUnique: counts.size,
    alreadyCovered: coveredCount,
    missingTotal: missing.length,
    topMissing: missing.slice(0, opts.limit),
  };

  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`Antigravity v${payload.clientVersion} 词库增量比对报告`);
  console.log(
    `扫描前端包: ${payload.scannedBundles} 个 (${payload.scannedMB} MB) | 现有词条: ${payload.existingDictKeys} | 提取候选: ${payload.extractedUnique} | 已覆盖: ${payload.alreadyCovered} | 候选未覆盖: ${payload.missingTotal}`
  );
  console.log('');
  for (const item of payload.topMissing) {
    console.log(`  [${String(item.hits).padStart(3, ' ')}x] ${item.text}   (${path.basename(item.source)})`);
  }
}

main();

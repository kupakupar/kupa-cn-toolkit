#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');

const E2E_TESTS = new Set([
  'test-cn-dict-236.mjs',
  'test-process-fold.mjs',
  'test-prompt-predict.mjs',
  'test-prompt-presets.mjs',
  'test-motion-step3.mjs',
  'test-ux-step1.mjs',
  'verify-panel-visual.mjs',
  'verify-release-banner-ui.mjs',
]);

const args = new Set(process.argv.slice(2));
const mode = args.has('--e2e') ? 'e2e' : args.has('--unit') ? 'unit' : 'all';

const allFiles = fs
  .readdirSync(TESTS_DIR)
  .filter((f) => /^(?:test-|verify-).+\.mjs$/i.test(f))
  .sort();

const selected = allFiles.filter((f) => {
  if (mode === 'unit') return !E2E_TESTS.has(f);
  if (mode === 'e2e') return E2E_TESTS.has(f);
  return true;
});

let passed = 0;
const failed = [];
const t0 = Date.now();

for (const file of selected) {
  const start = Date.now();
  const res = spawnSync(process.execPath, [path.join(TESTS_DIR, file)], {
    cwd: REPO_ROOT,
    env: { ...process.env, KUPA_PLUGIN_ROOT: REPO_ROOT },
    encoding: 'utf8',
    timeout: E2E_TESTS.has(file) ? 90_000 : 45_000,
  });
  const ms = Date.now() - start;
  if (res.status === 0) {
    passed++;
    console.log(`PASS ${file} (${ms}ms)`);
  } else {
    failed.push({ file, status: res.status, out: (res.stderr || res.stdout || '').trim() });
    console.error(`FAIL ${file} (exit=${res.status}, ${ms}ms)`);
    const lines = String(res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-18);
    for (const ln of lines) console.error('  ' + ln);
  }
}

const totalMs = Date.now() - t0;
console.log(`SUMMARY [${mode}]: ${passed}/${selected.length} passed, ${failed.length} failed (${totalMs}ms)`);
if (failed.length > 0) process.exit(1);

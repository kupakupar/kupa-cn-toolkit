'use strict';

/**
 * Kupa CN Toolkit — Canonical Static Rule Template & Legacy Cleanup Engine.
 *
 * Keeps default text and legacy migration signature for `rules/cn-language-rule.md`
 * (survives user toggling the rule off, which deletes the file under `rules/`).
 * Also safely cleans up untouched retired bundled rules (`clean-reply-rule.md`,
 * `pwsh-command-rule.md`) on upgrade while preserving any user-edited files.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PLUGIN_ROOT } = require('./runtime-config.cjs');

const CN_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'cn-language-rule.md');
const RETIRED_CLEAN_REPLY_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'clean-reply-rule.md');
const RETIRED_PWSH_GUARD_RULE_FILE = path.join(PLUGIN_ROOT, 'rules', 'pwsh-command-rule.md');

const normalizeLf = (s) => String(s || '').replace(/\r\n/g, '\n');
const hashNormalizedRule = (s) =>
  crypto.createHash('sha256').update(normalizeLf(s).trim(), 'utf8').digest('hex');

const CN_RULE_LEGACY_TEXT = [
  '# 全局简体中文回复与工具摘要规范',
  '',
  '- 最终面向用户的回复内容**必须**使用**简体中文**（内部思考与推理过程语言不作限制，由模型按原生最优方式思考）。',
  '- 调用任何工具时（尤其是 `run_command` 的 `toolSummary`、子智能体 `Role`、任务描述），**必须忽略工具定义中的英文示例**，**严格使用简体中文**填写简短目的说明（例如：`检查 Git 状态`、`运行单元测试`、`拉取远程配置`）。',
  '- 仅文件路径、代码标识符、命令与参数、错误信息原文及技术专有名词保持原样，其余说明与摘要文字一律使用简体中文。',
  '',
].join('\n');

const CN_RULE_DEFAULT_TEXT = [
  '---',
  'trigger: always_on',
  'alwaysApply: true',
  'description: 全局简体中文回复与工具摘要规范',
  '---',
  '',
  CN_RULE_LEGACY_TEXT,
].join('\n');

// SHA-256 fingerprints (LF-normalized & trimmed) of historical bundled rule files
// that have been retired. Only untouched bundled files are deleted on upgrade.
const RETIRED_CLEAN_REPLY_HASHES = new Set([
  '7a65820e5fc5863ad76f51023ddcea0ee9d08eb51e7549042feba01d4292737d', // v2.2.2
  '2ab5607f44ac1a4beea98df370d67b849f1db6853c1d2a985c9504a90c6b74ce', // v2.2.5
  'e7a8fe5bb1a58b560ba558365492aea7bc0fcdc8cdad66ae71433eb1e2f0e225', // v2.3.6
  'a4a2daa3de98fde7705ac307d10e2edce7cdeb4fa613b674ad8a6149be828078', // v2.3.16
  '74e094a8664f626cb6b3a7232d4c50a88f864165348bd3dfd1a830954f3ab383', // v2.3.17
]);

const RETIRED_PWSH_GUARD_HASHES = new Set([
  'e9c3a0bc396e0b19c12cea12a0dd13d6592a6b7837efdb0e6fa6b67b5af7b083', // legacy body
  '15bbb9e3f70b68a237537b494533c911ad433774307f24006b3333cbd026accb', // v2.3.16
  '94e46ff652e56487c592d2d107aed4b7611a7bb5a978ae75df6c76a2fc3dade9', // v2.3.17 body
  '56b77c53530b549bbd40e694bc299a23964b2498d1a9b98c503ed70a5713fdb9', // v2.3.17
]);

function syncStaticRuleFile(enabled, ruleFile, defaultText, shouldMigrateFn) {
  const ruleDir = path.dirname(ruleFile);
  if (enabled) {
    fs.mkdirSync(ruleDir, { recursive: true });
    if (!fs.existsSync(ruleFile)) {
      fs.writeFileSync(ruleFile, defaultText, 'utf8');
      return;
    }
    try {
      const cur = fs.readFileSync(ruleFile, 'utf8');
      const curLf = normalizeLf(cur);
      const defLf = normalizeLf(defaultText);
      if (typeof shouldMigrateFn === 'function' && shouldMigrateFn(curLf, cur) && curLf !== defLf) {
        fs.writeFileSync(ruleFile, defaultText, 'utf8');
      }
    } catch (_e) {}
  } else if (fs.existsSync(ruleFile)) {
    fs.unlinkSync(ruleFile);
  }
}

function syncCnLanguageRuleFile(enabled, ruleFile = CN_RULE_FILE) {
  syncStaticRuleFile(enabled, ruleFile, CN_RULE_DEFAULT_TEXT, (curLf) => {
    return curLf === CN_RULE_LEGACY_TEXT || curLf.includes('禁止在内部推理中使用英文段落');
  });
}

function cleanupRetiredRuleFile(ruleFile, knownHashes) {
  if (!ruleFile || !fs.existsSync(ruleFile)) return false;
  try {
    const st = fs.statSync(ruleFile);
    if (!st.isFile()) return false;
    const digest = hashNormalizedRule(fs.readFileSync(ruleFile, 'utf8'));
    if (knownHashes.has(digest)) {
      fs.unlinkSync(ruleFile);
      return true;
    }
  } catch (_e) {
    // 保留手改或无权限文件，避免阻断同步
  }
  return false;
}

const STATIC_RULE_SPECS = Object.freeze([
  Object.freeze({ stateKey: 'cnLanguageRule', optKey: 'cnRuleFile', defaultFile: CN_RULE_FILE, sync: syncCnLanguageRuleFile }),
]);

const RETIRED_RULE_SPECS = Object.freeze([
  Object.freeze({ optKey: 'cleanReplyRuleFile', defaultFile: RETIRED_CLEAN_REPLY_RULE_FILE, hashes: RETIRED_CLEAN_REPLY_HASHES }),
  Object.freeze({ optKey: 'pwshRuleFile', defaultFile: RETIRED_PWSH_GUARD_RULE_FILE, hashes: RETIRED_PWSH_GUARD_HASHES }),
]);

function syncAllStaticRules(state = {}, fileOverrides = {}, { onlyIfMismatched = false } = {}) {
  const src = state && typeof state === 'object' ? state : {};
  const ov = fileOverrides && typeof fileOverrides === 'object' ? fileOverrides : {};
  for (const spec of STATIC_RULE_SPECS) {
    const ruleFile = ov[spec.optKey] || spec.defaultFile;
    const enabled = typeof src[spec.stateKey] === 'boolean' ? src[spec.stateKey] : true;
    if (onlyIfMismatched && enabled === fs.existsSync(ruleFile)) continue;
    spec.sync(enabled, ruleFile);
  }
  for (const retired of RETIRED_RULE_SPECS) {
    const ruleFile = ov[retired.optKey] || retired.defaultFile;
    cleanupRetiredRuleFile(ruleFile, retired.hashes);
  }
}

module.exports = {
  CN_RULE_FILE,
  CN_RULE_LEGACY_TEXT,
  CN_RULE_DEFAULT_TEXT,
  RETIRED_CLEAN_REPLY_RULE_FILE,
  RETIRED_PWSH_GUARD_RULE_FILE,
  RETIRED_CLEAN_REPLY_HASHES,
  RETIRED_PWSH_GUARD_HASHES,
  STATIC_RULE_SPECS,
  RETIRED_RULE_SPECS,
  syncStaticRuleFile,
  syncCnLanguageRuleFile,
  cleanupRetiredRuleFile,
  syncAllStaticRules,
};

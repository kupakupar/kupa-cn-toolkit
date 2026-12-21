#!/usr/bin/env node
/**
 * Kupa CN Toolkit — Enforceable Architecture & Contract Guard
 *
 * Runs zero-dependency static + VM compile + contract parity checks across the repository:
 *  1. Runtime whitelist collection & forbidden path / forbidden cloud-token scan
 *  2. JS/CJS/MJS syntax & VM compile check (incl. generated localization & context_monitor renderer)
 *  3. JSON schema & dictionary integrity
 *  4. Version Single Source of Truth parity
 *  5. Panel UI DOM ID <-> app.js $() & API/Bridge route contract parity
 *  6. Rule templates LF-normalized parity
 *  7. Module dependency graph & unauthorized circular dependency check
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

// Explicit runtime distribution whitelist — repo engineering directories
// (tests/, scripts/, docs/, .github/, package.json, manifest.json, install.*)
// are strictly excluded from Release ZIP packages.
export const RUNTIME_ROOT_FILES = ['hooks.json', 'mcp_config.json', 'plugin.json', 'README.md'];
export const RUNTIME_ROOT_DIRS = ['assets', 'desktop', 'hooks', 'lib', 'mcp', 'rules', 'sidecars', 'skills', 'vendor'];

const FORBIDDEN_REL_PATTERNS = [
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)node_modules(?:\/|$)/i,
  /(?:^|\/)scripts(?:\/|$)/i,
  /(?:^|\/)tests(?:\/|$)/i,
  /(?:^|\/)docs(?:\/|$)/i,
  /(?:^|\/)tools(?:\/|$)/i,
  /^rules\/AGENTS\.md$/i,
  /^agents\/kupadesk\.md$/i,
  /\.(?:pem|key)$/i,
];

const FORBIDDEN_CONTENT_TOKENS = [
  'kupakupa.vip',
  'cloud-client',
  'hooks/inject',
  'prompt.compile',
  'presets.upsert',
  'cloud.activate',
  'update.install',
  'GetModelResponse',
  '/api/desktop/action',
  '/api/cn/action',
  /\bStartBattleMode\b/,
];

const TEXT_EXT_RE = /\.(?:js|cjs|mjs|json|md|html|css|svg|txt|ps1|sh|cmd)$/i;

export function collectRuntimeFiles(rootDir = REPO_ROOT) {
  const out = [];
  for (const name of RUNTIME_ROOT_FILES) {
    const full = path.join(rootDir, name);
    if (fs.existsSync(full)) out.push({ relPath: name, full });
  }
  const walk = (absDir, relBase) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(absDir, ent.name);
      const relPath = `${relBase}/${ent.name}`;
      if (ent.isDirectory()) {
        walk(full, relPath);
      } else if (ent.isFile()) {
        out.push({ relPath, full });
      }
    }
  };
  for (const dirName of RUNTIME_ROOT_DIRS) {
    const full = path.join(rootDir, dirName);
    if (fs.existsSync(full)) walk(full, dirName);
  }
  return out;
}

export function runArchitectureGuard() {
  const failures = [];
  function check(name, fn) {
    try {
      fn();
      console.log(`OK   ${name}`);
    } catch (err) {
      failures.push({ name, message: err?.message || String(err) });
      console.error(`FAIL ${name}: ${err?.message || String(err)}`);
    }
  }
  
  const runtimeFiles = collectRuntimeFiles(REPO_ROOT);
  
  // 1. Runtime whitelist paths & forbidden tokens
  check('runtime-whitelist-safety', () => {
    assert.ok(runtimeFiles.length >= 45, `运行时文件数异常偏少: ${runtimeFiles.length}`);
    for (const f of runtimeFiles) {
      for (const pat of FORBIDDEN_REL_PATTERNS) {
        assert.ok(!pat.test(f.relPath), `禁止进入运行时包的路径: ${f.relPath}`);
      }
      if (!TEXT_EXT_RE.test(f.relPath)) continue;
      const text = fs.readFileSync(f.full, 'utf8');
      for (const tok of FORBIDDEN_CONTENT_TOKENS) {
        const hit = typeof tok === 'string' ? text.includes(tok) : tok.test(text);
        assert.ok(!hit, `运行时文件命中禁词 ${String(tok)}: ${f.relPath}`);
      }
    }
  });
  
  // 2. JSON integrity across metadata & dicts
  check('json-integrity', () => {
    const jsonFiles = runtimeFiles.filter((f) => f.relPath.endsWith('.json'));
    jsonFiles.push({ relPath: 'manifest.json', full: path.join(REPO_ROOT, 'manifest.json') });
    jsonFiles.push({ relPath: 'package.json', full: path.join(REPO_ROOT, 'package.json') });
    for (const f of jsonFiles) {
      if (!fs.existsSync(f.full)) continue;
      JSON.parse(fs.readFileSync(f.full, 'utf8'));
    }
  });
  
  // 3. JS/CJS/MJS syntax & VM compile check (incl. generated payloads)
  check('js-syntax-and-generated-payloads', () => {
    for (const f of runtimeFiles) {
      if (/\.(?:js|cjs)$/.test(f.relPath)) {
        const src = fs.readFileSync(f.full, 'utf8').replace(/^#!.*\r?\n/, '');
        new vm.Script(src, { filename: f.relPath });
      } else if (f.relPath.endsWith('.mjs')) {
        const chk = spawnSync(process.execPath, ['--check', f.full], { encoding: 'utf8' });
        assert.equal(chk.status, 0, `${f.relPath} 语法校验失败: ${(chk.stderr || chk.stdout || '').trim()}`);
      }
    }
    const locEngine = require(path.join(REPO_ROOT, 'vendor/antigravity-desktop-cn/localization_engine.js'));
    const generatedLoc = locEngine.generateJs();
    new vm.Script(generatedLoc, { filename: 'generated:localization.js' });
    const ctxMod = require(path.join(REPO_ROOT, 'vendor/antigravity-desktop-cn/context_monitor.js'));
    new vm.Script(ctxMod.RENDERER_INJECT_SOURCE, { filename: 'generated:context_monitor_renderer.js' });
  });
  
  // 4. Version Single Source of Truth parity
  check('version-ssot-parity', () => {
    const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    const ver = String(plugin.version || '');
    assert.match(ver, /^\d+\.\d+\.\d+$/, `plugin.json version 非法: ${ver}`);
  
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, ver, `manifest.json (${manifest.version}) 与 plugin.json (${ver}) 不一致`);
    assert.equal(manifest.tag, `v${ver}`, `manifest.json tag (${manifest.tag}) 与 v${ver} 不一致`);
    assert.ok(
      String(manifest.downloadUrl || '').endsWith(`/releases/download/v${ver}/kupa-cn-toolkit-v${ver}.zip`),
      `manifest.json downloadUrl (${manifest.downloadUrl}) 与 v${ver} 不一致`
    );
  
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes(`v${ver}`), `README.md 未同步至 v${ver}`);
  
    const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
    const mCtrl = appJs.match(/const\s+PANEL_CTRL_VERSION\s*=\s*'([^']+)'/);
    assert.ok(mCtrl, 'app.js 缺少 PANEL_CTRL_VERSION');
    assert.equal(mCtrl[1], ver, `app.js PANEL_CTRL_VERSION (${mCtrl[1]}) 与 plugin.json (${ver}) 不一致`);

    const sidecarPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/package.json'), 'utf8'));
    assert.equal(sidecarPkg.version, ver, `sidecars/prompt_panel/package.json (${sidecarPkg.version}) 与 plugin.json (${ver}) 不一致`);

    assert.ok(!appJs.includes("'2.3.0'"), 'app.js 存在过期硬编码版本号 2.3.0');
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
    assert.ok(!indexHtml.includes('v2.3.0'), 'index.html 存在过期占位版本号 v2.3.0');
  });

  // 4b. Architectural boundary & anti-regression guards
  check('architecture-boundaries-batch1', () => {
    const launcherSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/cdp-launcher.cjs'), 'utf8');
    assert.ok(!launcherSrc.includes('vendor/antigravity-file-reveal-plugin'), 'lib/cdp-launcher.cjs 禁止反向依赖遗留 vendor/antigravity-file-reveal-plugin');

    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/main.mjs'), 'utf8');
    assert.ok(!mainSrc.includes('localhost:5387'), 'sidecars/prompt_panel/main.mjs 禁止硬编码脏默认地址 localhost:5387');
    assert.ok(!mainSrc.includes('process.env.ANTIGRAVITY_LS_ADDRESS'), 'sidecars/prompt_panel/main.mjs 必须通过 getLsConfigFromEnv() 统一读取 LS 配置');

    const cnCoreSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/cn-core.cjs'), 'utf8');
    assert.ok(!cnCoreSrc.includes("stateFile + '.tmp'"), 'lib/cn-core.cjs 禁止使用无随机后缀的固定 state.json.tmp');

    // Batch 2 architectural boundaries: zero reverse dependency on legacy desktop/main-host.cjs
    const cdpInjSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/cdp-injector.mjs'), 'utf8');
    assert.ok(!cdpInjSrc.includes('main-host.cjs'), 'lib/cdp-injector.mjs 禁止反向依赖 desktop/main-host.cjs');
    assert.ok(!mainSrc.includes('main-host.cjs'), 'sidecars/prompt_panel/main.mjs 禁止反向依赖 desktop/main-host.cjs');

    const quotaSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/quota-usage.mjs'), 'utf8');
    assert.ok(!quotaSrc.includes('function createStreamJsonProjector'), 'lib/quota-usage.mjs 禁止保留内联流式 JSON 投影器副本');

    for (const hookRel of ['hooks/auto-title.mjs']) {
      const hSrc = fs.readFileSync(path.join(REPO_ROOT, hookRel), 'utf8');
      assert.ok(!hSrc.includes('async function readStdinSafe'), `${hookRel} 禁止保留重复 readStdinSafe 实现`);
    }

    // Batch 3 architectural & security boundaries
    for (const psRel of ['lib/cdp-launcher.cjs', 'lib/cn-core.cjs', 'lib/sync-crypto.mjs']) {
      const psSrc = fs.readFileSync(path.join(REPO_ROOT, psRel), 'utf8');
      assert.ok(!/@['"](?:\\r?\\n|\r?\n)[\s\S]*?\$\{/.test(psSrc), `${psRel} 禁止使用可被注入的 PowerShell Here-String 插值`);
      if (psRel !== 'lib/sync-crypto.mjs') {
        assert.ok(psSrc.includes('win-process.cjs'), `${psRel} 必须统一复用 lib/win-process.cjs`);
      }
    }
    const bridgeServerSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/bridge-server.mjs'), 'utf8');
    assert.ok(bridgeServerSrc.includes('timingSafeEqual'), 'sidecars/prompt_panel/bridge-server.mjs 必须对 x-hook-secret 使用常量时间比较');

    // Batch 4 browser runtime core & payload hygiene invariants
    const locSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor/antigravity-desktop-cn/localization_engine.js'), 'utf8');
    assert.ok(!locSrc.includes('JSON.stringify(fullDict, null, 4)'), 'localization_engine.js 禁止输出缩进版词典 JSON');
    assert.ok(!locSrc.includes('REPLACEMENT_ENTRIES_PLACEHOLDER'), 'localization_engine.js 禁止双份序列化 longEntries');
    assert.ok(!locSrc.includes('data-kupadesk-bar'), 'localization_engine.js 禁止保留已废弃选择器 data-kupadesk-bar');
    assert.ok(!locSrc.includes('patchArchive') && !locSrc.includes('installLocalization'), 'localization_engine.js 禁止残留 app.asar 改包逻辑');
    const ctxSrc = fs.readFileSync(path.join(REPO_ROOT, 'vendor/antigravity-desktop-cn/context_monitor.js'), 'utf8');
    assert.ok(!ctxSrc.includes('2147483647'), 'context_monitor.js 禁止使用极值 z-index 2147483647 遮挡 Toast 与右键菜单');
    assert.ok(ctxSrc.includes("require('../../lib/stream-json-projector.cjs')"), 'context_monitor.js 必须直接复用 lib/stream-json-projector.cjs');
    assert.ok(!ctxSrc.includes('initAntigravityContextMonitor') && !ctxSrc.includes("process.type !== 'browser'"), 'context_monitor.js 禁止残留 Electron app.asar 注入逻辑');
    assert.ok(cdpInjSrc.includes('cdp-runtime-core.js'), 'lib/cdp-injector.mjs 必须注入 lib/cdp-runtime-core.js');

    // Batch 5 + v2.8.0 renderer decomposition & panel CSS/state invariants
    const widgetSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/renderer-widget.js'), 'utf8');
    const widgetLines = widgetSrc.split(/\r?\n/).length;
    assert.ok(widgetLines < 650, `desktop/renderer-widget.js 应保持轻量 Toast/宿主总线 (<650 行)，当前 ${widgetLines} 行`);
    assert.ok(widgetSrc.includes('window.__kupadeskShowToast') && widgetSrc.includes('window.__kupaDesktopHost'), 'desktop/renderer-widget.js 必须保留 __kupadeskShowToast 与 __kupaDesktopHost 共享总线');
    assert.ok(!widgetSrc.includes('kupadesk-float-host') && !widgetSrc.includes('data-kupadesk-topbar'), 'desktop/renderer-widget.js 禁止重新引入已下线的悬浮窗/顶栏入口');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'desktop/renderer-thought-translate.js')), '缺少 desktop/renderer-thought-translate.js');
    assert.ok(cdpInjSrc.includes('renderer-thought-translate.js'), 'lib/cdp-injector.mjs 必须注入 renderer-thought-translate.js');
    assert.ok(!cdpInjSrc.includes('renderer-ls-rpc.js'), 'lib/cdp-injector.mjs 禁止注入已下线的 renderer-ls-rpc.js');
    const panelCss = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
    assert.ok(!panelCss.includes('.kd-narrow'), 'styles.css 禁止保留重复的 .kd-narrow 断点（统一由 @container 控制）');
    const panelJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
    assert.ok(panelJs.includes('activeConfirm') && !panelJs.includes('confirmMainRestart'), 'app.js 必须使用单一权威 activeConfirm 状态');
    for (const enumField of ['releasePhase', 'titlePhase', 'translateOp', 'openDrawer']) {
      assert.ok(panelJs.includes(`${enumField}:`), `app.js 必须保留显式状态机枚举 ${enumField}`);
    }
    const presetsClientSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/cdp-prompt-presets.js'), 'utf8');
    assert.ok(presetsClientSrc.includes('loadPhase:'), 'lib/cdp-prompt-presets.js 必须使用单一 loadPhase 状态机');

    // Single-source slimming invariants: shared ZIP codec, async-only brain cleaner, zero dead brandTitle pass-through
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'lib/zip-codec.mjs')), '缺少公共 ZIP 编解码模块 lib/zip-codec.mjs');
    for (const zipConsumer of ['lib/self-updater.mjs', 'lib/sync-plugin-blobs.mjs', 'tools/release.mjs']) {
      const zSrc = fs.readFileSync(path.join(REPO_ROOT, zipConsumer), 'utf8');
      assert.ok(!zSrc.includes('0xedb88320') && !zSrc.includes('0x06054b50'), `${zipConsumer} 禁止重复实现 CRC-32/ZIP，必须复用 lib/zip-codec.mjs`);
    }
    const brainSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/brain-cleaner.mjs'), 'utf8');
    assert.ok(!/export\s+function\s+(?:scanBrainCache|cleanBrainCache)\b/.test(brainSrc), 'lib/brain-cleaner.mjs 禁止回退同步双实现，仅保留 Async 单源');
    for (const noBrandFile of ['lib/cn-core.cjs', 'lib/cdp-injector.mjs', 'lib/runtime-config.cjs', 'lib/sync-manifest.mjs', 'sidecars/prompt_panel/controller.mjs']) {
      const nbSrc = fs.readFileSync(path.join(REPO_ROOT, noBrandFile), 'utf8');
      assert.ok(!nbSrc.includes('brandTitle'), `${noBrandFile} 禁止回退已废弃的 brandTitle 死透传`);
    }

    // Batch 6 backend god-module decomposition & safety invariants
    const lineCount = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount('lib/quota-usage.mjs') < 550, `lib/quota-usage.mjs 应保持编排层轻量化 (<550 行)`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'lib/quota-parser.mjs')), '缺少 lib/quota-parser.mjs');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'lib/usage-aggregator.mjs')), '缺少 lib/usage-aggregator.mjs');

    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'lib/brain-cleaner.mjs')), '缺少 lib/brain-cleaner.mjs');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'lib/conversation-exporter.mjs')), '缺少 lib/conversation-exporter.mjs');

    // Retired module anti-regression guard (v2.3.9 + v2.3.17 + v2.3.20 + v2.6.0 + v2.8.0 cleanup)
    for (const retired of [
      'lib/cdp-task-notify.js',
      'lib/workspace-tools.mjs',
      'rules/fast-mcp-rule.md',
      'rules/pwsh-command-rule.md',
      'rules/clean-reply-rule.md',
      'hooks/command-guard.mjs',
      'lib/command-guard.cjs',
      'desktop/install-desktop.cjs',
      'desktop/main-host.cjs',
      'desktop/renderer-ls-rpc.js',
      'lib/cn-runner.cjs',
      'vendor/antigravity-file-reveal-plugin',
      'lib/cdp-prompt-predict.js',
      'lib/prompt-predictor.mjs',
    ]) {
      assert.ok(!fs.existsSync(path.join(REPO_ROOT, retired)), `已下线的废弃模块不得重新引入: ${retired}`);
    }

    // Cloud sync invariants: zero secret keys in KUPA_STATE_SYNC_KEYS & 3-way async op parity
    const syncManifestSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/sync-manifest.mjs'), 'utf8');
    const syncKeysBlock = syncManifestSrc.match(/export const KUPA_STATE_SYNC_KEYS = Object\.freeze\(\[([\s\S]*?)\]\);/);
    assert.ok(syncKeysBlock, 'lib/sync-manifest.mjs 缺少 KUPA_STATE_SYNC_KEYS');
    assert.ok(
      !/(?:ApiKey|Secret|Token|Password|Passphrase)/i.test(syncKeysBlock[1]),
      'KUPA_STATE_SYNC_KEYS 禁止包含任何密钥字段'
    );
    const syncCoordSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/sync-coordinator.mjs'), 'utf8');
    for (const longOp of ['push', 'pull', 'rollback', 'installMarketplace']) {
      assert.ok(syncCoordSrc.includes(`'${longOp}'`), `sync-coordinator.mjs 缺少异步云同步操作 ${longOp}`);
      assert.ok(panelJs.includes(`${longOp}:`), `app.js LONG_SYNC_OP_LABELS 缺少异步云同步操作 ${longOp}`);
    }

    // Installer hygiene: install.sh zero CRLF & install.ps1 zero official Antigravity.lnk mutation
    const installShSrc = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf8');
    assert.ok(!installShSrc.includes('\r'), 'install.sh 严格禁止 CRLF 换行');
    const installPs1Src = fs.readFileSync(path.join(REPO_ROOT, 'install.ps1'), 'utf8');
    assert.ok(
      !installPs1Src.includes("'Antigravity.lnk'"),
      'install.ps1 禁止改写官方 Antigravity.lnk（只允许创建独立增强快捷方式）'
    );
    if (process.platform === 'win32') {
      const ps1Path = path.join(REPO_ROOT, 'install.ps1').replace(/'/g, "''");
      const psChk = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path}', [ref]$null, [ref]$errs); if ($errs -and $errs.Count -gt 0) { throw ($errs | Out-String) }`,
        ],
        { encoding: 'utf8', windowsHide: true }
      );
      assert.equal(psChk.status, 0, `install.ps1 AST 语法校验失败: ${(psChk.stderr || psChk.stdout || '').trim()}`);
    }

    // Official MCP App global sidebar entrypoint contract guard
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
    const kupaMcp = mcpCfg?.mcpServers?.['kupa-cn-toolkit'];
    assert.ok(kupaMcp && Array.isArray(kupaMcp.args) && kupaMcp.args.some((a) => String(a).includes('mcp/app-server.mjs')), 'mcp_config.json 必须注册 ${PLUGIN_ROOT}/mcp/app-server.mjs');
    const mcpSrvSrc = fs.readFileSync(path.join(REPO_ROOT, 'mcp/app-server.mjs'), 'utf8');
    assert.ok(mcpSrvSrc.includes('ui://kupa-cn-toolkit/app.html') && mcpSrvSrc.includes('text/html;profile=mcp-app'), 'mcp/app-server.mjs 必须声明 ui:// MCP App 资源');
    assert.ok(mcpSrvSrc.includes('com.google.antigravity/ui') && mcpSrvSrc.includes("type: 'global'"), 'mcp/app-server.mjs 必须声明左侧栏 global 入口');
    assert.ok(mcpSrvSrc.includes("visibility: ['app']"), 'mcp/app-server.mjs 内部桥接工具必须仅对 App 可见');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'vendor/mcp-ext-apps/ext-apps-client.js')), '缺少 vendor/mcp-ext-apps/ext-apps-client.js');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'vendor/mcp-ext-apps/LICENSE.txt')), '缺少 vendor/mcp-ext-apps/LICENSE.txt');

    // v2.8.0 retired floating-window shell & prompt-prediction anti-regression guard
    for (const slimFile of [
      'lib/cn-core.cjs',
      'lib/cdp-injector.mjs',
      'lib/runtime-config.cjs',
      'lib/sync-manifest.mjs',
      'sidecars/prompt_panel/controller.mjs',
      'mcp/app-server.mjs',
    ]) {
      const s = fs.readFileSync(path.join(REPO_ROOT, slimFile), 'utf8');
      assert.ok(
        !/\b(?:enableTopbarWidget|enablePromptPredict|promptPredictModel|readPanelAssets|readLogoDataUrl)\b/.test(s),
        `${slimFile} 禁止重新引入已下线的悬浮窗开关/下一句预知/面板资产读取器`
      );
    }
    const llmTransSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/llm-translation.cjs'), 'utf8');
    assert.ok(!/\b(?:readPanelAssets|readLogoDataUrl)\b/.test(llmTransSrc), 'lib/llm-translation.cjs 禁止残留已下线的 readPanelAssets / readLogoDataUrl');

    // v2.9.0 built-in Hy-MT3 offline engine security invariants
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'lib/local-hymt.cjs')), '缺少高质离线翻译模块 lib/local-hymt.cjs');
    const hyMtSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/local-hymt.cjs'), 'utf8');
    assert.ok(hyMtSrc.includes("u.protocol !== 'https:'"), 'lib/local-hymt.cjs 必须强制 HTTPS 下载与重定向协议校验');
    assert.ok(hyMtSrc.includes("'127.0.0.1'") && !hyMtSrc.includes("'0.0.0.0'"), 'lib/local-hymt.cjs 仅允许绑定 127.0.0.1 回环端口');
    assert.ok(hyMtSrc.includes('extractZipEntries') && !hyMtSrc.includes('0xedb88320'), 'lib/local-hymt.cjs 必须复用 lib/zip-codec.mjs 解压 ZIP');

    assert.ok(lineCount('sidecars/prompt_panel/main.mjs') < 350, `sidecars/prompt_panel/main.mjs 应保持薄入口 (<350 行)`);
    const controllerSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/controller.mjs'), 'utf8');
    assert.ok(!/['"]sidecar_sdk['"]/.test(controllerSrc), 'sidecars/prompt_panel/controller.mjs 禁止直接依赖 sidecar_sdk 以保证单测可独立运行');
    assert.ok(!controllerSrc.includes('main-host.cjs'), 'sidecars/prompt_panel/controller.mjs 禁止反向依赖 desktop/main-host.cjs');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/title-coordinator.mjs')), '缺少 title-coordinator.mjs');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/ls-watchdog.mjs')), '缺少 ls-watchdog.mjs');
  });
  
  // 5. Panel HTML ID <-> app.js $() contract & API routes contract
  check('panel-ui-and-api-contract', () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/index.html'), 'utf8');
    const css = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/styles.css'), 'utf8');
    const appJs = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/app.js'), 'utf8');
    assert.ok(
      !/fonts\.(?:googleapis|gstatic)\.com/i.test(html) && !/fonts\.(?:googleapis|gstatic)\.com/i.test(css),
      '侧边面板禁止静态引用外网 Google Fonts，防止离线/无代理环境挂起'
    );
  
    const htmlIds = new Set();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      assert.ok(!htmlIds.has(m[1]), `index.html 存在重复 ID: #${m[1]}`);
      htmlIds.add(m[1]);
    }
    assert.ok(htmlIds.has('card-desktop-mount'), 'index.html 缺失页面哨兵 #card-desktop-mount');
  
    for (const m of appJs.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
      assert.ok(htmlIds.has(m[1]), `app.js 引用了 index.html 中不存在的 ID: #${m[1]}`);
    }
  
    // Every route referenced in app.js POST_BRIDGE_MAP must exist in main.mjs (or action router)
    const sidecarSources = fs
      .readdirSync(path.join(REPO_ROOT, 'sidecars/prompt_panel'))
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel', f), 'utf8'))
      .join('\n');
  
    const mapBlock = appJs.match(/const\s+POST_BRIDGE_MAP\s*=\s*\{([\s\S]*?)\};/);
    assert.ok(mapBlock, 'app.js 缺少 POST_BRIDGE_MAP');
    const mcpSrvSrc = fs.readFileSync(path.join(REPO_ROOT, 'mcp/app-server.mjs'), 'utf8');
    const mcpAllowBlock = mcpSrvSrc.match(/export const ALLOWED_PANEL_ACTIONS = Object\.freeze\(\s*new Set\(\[([\s\S]*?)\]\)/);
    assert.ok(mcpAllowBlock, 'mcp/app-server.mjs 缺少 ALLOWED_PANEL_ACTIONS');
    const mcpAllowedActions = new Set([...mcpAllowBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
    const ctrlSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars/prompt_panel/controller.mjs'), 'utf8');
    for (const m of mapBlock[1].matchAll(/'(\/api\/[^']+)'\s*:\s*'([^']+)'/g)) {
      const [, route, action] = m;
      assert.ok(sidecarSources.includes(`'${route}'`), `Sidecar 后端缺少 POST 路由 ${route}`);
      assert.ok(ctrlSrc.includes(`case '${action}':`), `controller.mjs 缺少 action 分支 ${action}`);
      assert.ok(mcpAllowedActions.has(action), `mcp/app-server.mjs ALLOWED_PANEL_ACTIONS 缺少面板动作 ${action}`);
    }
  });
  
  // 6. Static rules LF-normalized SSOT parity
  check('rules-ssot-parity', () => {
    const cnCore = require(path.join(REPO_ROOT, 'lib/cn-core.cjs'));
    const norm = (s) => String(s || '').replace(/\r\n/g, '\n');
    const actualCn = fs.readFileSync(path.join(REPO_ROOT, 'rules/cn-language-rule.md'), 'utf8');
    assert.equal(norm(actualCn), norm(cnCore.CN_RULE_DEFAULT_TEXT), '规则文件 rules/cn-language-rule.md 与默认模板不一致');
  });
  
  // 7. Static module dependency cycle check (JS/CJS/MJS under lib/, hooks/, mcp/, sidecars/, desktop/)
  check('module-dependency-cycle-check', () => {
    const scanFiles = runtimeFiles.filter(
      (f) => /^(?:lib|hooks|mcp|sidecars|desktop)\//.test(f.relPath) && /\.(?:js|cjs|mjs)$/.test(f.relPath)
    );
    const fileSet = new Set(scanFiles.map((f) => f.relPath));
    const adj = new Map();
  
    const resolveRel = (fromRel, spec) => {
      if (!spec.startsWith('.')) return null;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
      for (const cand of [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`]) {
        if (fileSet.has(cand)) return cand;
      }
      return null;
    };
  
    for (const f of scanFiles) {
      const src = fs.readFileSync(f.full, 'utf8');
      const deps = new Set();
      for (const m of src.matchAll(
        /(?:require\(\s*|import\(\s*|(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?)['"](\.\.?\/[^'"]+)['"]/g
      )) {
        const target = resolveRel(f.relPath, m[1]);
        if (target && target !== f.relPath) deps.add(target);
      }
      adj.set(f.relPath, [...deps]);
    }
  
    // Zero module cycles allowed across the entire runtime codebase
    const ALLOWED_CYCLES = new Set();
  
    const visiting = new Set();
    const visited = new Set();
    const stack = [];
    const cycles = [];
  
    const dfs = (node) => {
      visiting.add(node);
      stack.push(node);
      for (const next of adj.get(node) || []) {
        if (visiting.has(next)) {
          const idx = stack.indexOf(next);
          const cyc = stack.slice(idx).concat(next);
          const edges = [];
          for (let i = 0; i < cyc.length - 1; i++) edges.push(`${cyc[i]}->${cyc[i + 1]}`);
          if (!edges.every((e) => ALLOWED_CYCLES.has(e))) {
            cycles.push(cyc.join(' -> '));
          }
        } else if (!visited.has(next)) {
          dfs(next);
        }
      }
      stack.pop();
      visiting.delete(node);
      visited.add(node);
    };
  
    for (const node of adj.keys()) {
      if (!visited.has(node)) dfs(node);
    }
    assert.equal(cycles.length, 0, `检测到未批准的模块循环依赖:\n  ${cycles.join('\n  ')}`);
  });
  
  if (failures.length > 0) {
    console.error(`\nARCHITECTURE GUARD FAILED: ${failures.length} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nARCHITECTURE GUARD PASSED.');
  
}

const isEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(import.meta.url));
    const b = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();
if (isEntry) {
  runArchitectureGuard();
}

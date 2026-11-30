'use strict';

process.noAsar = true;

const fs = require('fs');
const path = require('path');
const child_process = require('child_process');
const vm = require('vm');
const {
  AsarArchive,
  detectInstallationDir,
  resolveResourcesDir,
  isAppRunning,
  sleepSync,
  closeAppProcesses,
  relaunchApp,
  setupLogger,
} = require('../vendor/antigravity-file-reveal-plugin/install');
const {
  PLUGIN_ROOT,
  VENDOR_CN_DIR,
  VENDOR_REVEAL_DIR,
  DESKTOP_INSTALLER,
  CN_MARKER,
  REVEAL_MARKER,
  KUPADESK_BRIDGE_MARKER,
  KUPADESK_LOADER_MARKER,
  ALLOWED_ACTIONS,
  ALLOWED_BRAND_TITLES,
  getDataDir,
  writeState,
  inspectEnvironment,
  dispatchAction,
  resolveRealNodeExecutable,
} = require('./cn-core.cjs');

function parseArgs(argv) {
  const opts = {
    action: '',
    brandTitle: 'english',
    delayMs: 0,
    logFile: '',
    dataDir: '',
    installDir: '',
    dryRun: false,
    noKill: false,
    autoRestart: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--action') opts.action = argv[++i] || '';
    else if (arg === '--brand-title') opts.brandTitle = argv[++i] || 'english';
    else if (arg === '--delay') opts.delayMs = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === '--log') opts.logFile = argv[++i] || '';
    else if (arg === '--data-dir') opts.dataDir = argv[++i] || '';
    else if (arg === '--install-dir') opts.installDir = argv[++i] || '';
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-kill') opts.noKill = true;
    else if (arg === '--auto-restart') opts.autoRestart = true;
  }

  return opts;
}

function readAsarPackageVersion(asarPath) {
  try {
    const buf = AsarArchive.readFile(asarPath, 'package.json');
    return buf ? JSON.parse(buf.toString('utf8')).version || '' : '';
  } catch (_e) {
    return '';
  }
}

function hasMarkerInAsarFile(asarPath, relPath, marker) {
  try {
    const buf = AsarArchive.readFile(asarPath, relPath);
    return Boolean(buf && buf.toString('utf8').includes(marker));
  } catch (_e) {
    return false;
  }
}

function removeStaleBackupIfUpdated(resourcesDir) {
  const asarPath = path.join(resourcesDir, 'app.asar');
  const bakPath = path.join(resourcesDir, 'app.asar.bak');
  if (!fs.existsSync(asarPath) || !fs.existsSync(bakPath)) return;

  if (!hasMarkerInAsarFile(asarPath, 'dist/preload.js', CN_MARKER)) {
    const curVer = readAsarPackageVersion(asarPath);
    const bakVer = readAsarPackageVersion(bakPath);
    console.log(`[检测] 发现官方新版本 app.asar (${curVer || 'unknown'}) 与旧备份 app.asar.bak (${bakVer || 'unknown'})，清理旧备份以防降级...`);
    fs.unlinkSync(bakPath);
  }
}

function runNodeScript(scriptPath, scriptArgs, cwd) {
  const nodeCmd = resolveRealNodeExecutable() || process.execPath;
  const res = child_process.spawnSync(nodeCmd, [scriptPath, ...scriptArgs], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.stdout) console.log(res.stdout.trimEnd());
  if (res.stderr) console.error(res.stderr.trimEnd());
  if (res.status !== 0) {
    throw new Error(`执行失败 (${path.basename(scriptPath)}, exit=${res.status})`);
  }
}

function validatePreloadAndMainSyntax(asarPath) {
  const preloadBuf = AsarArchive.readFile(asarPath, 'dist/preload.js');
  if (!preloadBuf) {
    throw new Error('未能从 app.asar 中读取 dist/preload.js');
  }
  const preloadCode = preloadBuf.toString('utf8');
  new vm.Script(preloadCode, { filename: 'dist/preload.js' });

  const mainBuf = AsarArchive.readFile(asarPath, 'dist/main.js');
  if (!mainBuf) {
    throw new Error('未能从 app.asar 中读取 dist/main.js');
  }
  const mainCode = mainBuf.toString('utf8');
  new vm.Script(mainCode, { filename: 'dist/main.js' });
  return { preloadCode, mainCode };
}

function runDryRun(opts, cnEngine, revealInstaller, installDir, asarPath) {
  const ver = readAsarPackageVersion(asarPath);
  console.log(`[Dry-Run] 动作: ${opts.action}`);
  console.log(`[Dry-Run] 客户端版本: ${ver || 'unknown'} (${asarPath})`);
  console.log(`[Dry-Run] 品牌标题模式: ${opts.brandTitle}`);

  if (opts.action === 'install-all' || opts.action === 'install-reveal') {
    const revealPluginSrc = fs.readFileSync(path.join(VENDOR_REVEAL_DIR, 'file_reveal_plugin.js'), 'utf8');
    new vm.Script(revealPluginSrc, { filename: 'file_reveal_plugin.js' });
  }
  const ctxMonitorSrc = fs.readFileSync(path.join(VENDOR_CN_DIR, 'context_monitor.js'), 'utf8');
  new vm.Script(ctxMonitorSrc, { filename: 'context_monitor.js' });
  const dictsDir = path.join(VENDOR_CN_DIR, 'dicts');
  for (const file of fs.readdirSync(dictsDir)) {
    if (file.endsWith('.json')) {
      JSON.parse(fs.readFileSync(path.join(dictsDir, file), 'utf8'));
    }
  }

  if (!fs.existsSync(DESKTOP_INSTALLER)) {
    throw new Error(`未找到桌面挂载器: ${DESKTOP_INSTALLER}`);
  }
  const desktopInstallerSrc = fs.readFileSync(DESKTOP_INSTALLER, 'utf8');
  new vm.Script(desktopInstallerSrc, { filename: 'install-desktop.cjs' });

  if (opts.action === 'install-all' || opts.action === 'install-cn' || opts.action === 'restore-official') {
    runNodeScript(cnEngine, ['--check-write', '--install-dir', installDir], VENDOR_CN_DIR);
    console.log('[Dry-Run] 汉化引擎写权限与路径检查通过');
  }

  if (opts.action === 'install-all' || opts.action === 'install-reveal' || opts.action === 'uninstall-reveal' || opts.action === 'restore-official') {
    const revealArgs = ['--dry-run', '--install-dir', installDir];
    if (opts.action === 'uninstall-reveal' || opts.action === 'restore-official') {
      revealArgs.unshift('--uninstall');
    }
    runNodeScript(revealInstaller, revealArgs, VENDOR_REVEAL_DIR);
  }

  if (opts.action === 'install-all' || opts.action === 'install-kupadesk' || opts.action === 'uninstall-kupadesk') {
    runNodeScript(DESKTOP_INSTALLER, ['--status'], PLUGIN_ROOT);
    console.log('[Dry-Run] Kupa CN Toolkit 桌面挂载器语法与环境检测通过');
  }

  console.log(`[Dry-Run] 动作 ${opts.action} 预检全部通过！`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = getDataDir(opts.dataDir);
  if (opts.dataDir) {
    process.env.PLUGIN_DATA = path.dirname(dataDir);
  }

  if (opts.action === 'status') {
    const status = inspectEnvironment({
      dataDir,
      manualDir: opts.installDir,
      skipLog: false,
    });
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (!ALLOWED_ACTIONS.includes(opts.action)) {
    throw new Error(`请通过 --action 指定有效动作 (${ALLOWED_ACTIONS.join(' | ')} | status)`);
  }
  if (!ALLOWED_BRAND_TITLES.includes(opts.brandTitle)) {
    throw new Error(`无效的 --brand-title 参数: ${opts.brandTitle}`);
  }

  const cnEngine = path.join(VENDOR_CN_DIR, 'localization_engine.js');
  const revealInstaller = path.join(VENDOR_REVEAL_DIR, 'install.js');
  if (!fs.existsSync(cnEngine)) {
    throw new Error(`未找到内置汉化引擎: ${cnEngine}`);
  }
  if (!fs.existsSync(revealInstaller)) {
    throw new Error(`未找到内置右键插件安装器: ${revealInstaller}`);
  }
  if (!fs.existsSync(DESKTOP_INSTALLER)) {
    throw new Error(`未找到桌面挂载器: ${DESKTOP_INSTALLER}`);
  }

  const installDir = detectInstallationDir(opts.installDir);
  const resourcesDir = resolveResourcesDir(installDir);
  const asarPath = path.join(resourcesDir, 'app.asar');
  const bakPath = path.join(resourcesDir, 'app.asar.bak');
  fs.accessSync(resourcesDir, fs.constants.W_OK | fs.constants.X_OK);
  fs.accessSync(asarPath, fs.constants.R_OK | fs.constants.W_OK);

  if (opts.dryRun) {
    runDryRun(opts, cnEngine, revealInstaller, installDir, asarPath);
    return;
  }

  if (opts.autoRestart) {
    const result = dispatchAction({
      action: opts.action,
      brandTitle: opts.brandTitle,
      delayMs: opts.delayMs > 0 ? opts.delayMs : 3500,
      installDir: opts.installDir,
      dataDir,
    });
    console.log(result.message);
    console.log(`[日志] ${result.logFile}`);
    return;
  }

  const targetLog = opts.logFile || path.join(dataDir, 'last-action.log');
  setupLogger(targetLog);

  if (opts.delayMs > 0) {
    console.log(`[等待] 延迟 ${opts.delayMs}ms 后执行 ${opts.action}...`);
    sleepSync(opts.delayMs);
  }

  const wasRunning = isAppRunning();
  if (!opts.noKill && wasRunning) {
    closeAppProcesses(asarPath);
  }

  if (opts.action === 'install-all') {
    removeStaleBackupIfUpdated(resourcesDir);
    console.log('[Step 1/3] 正在部署中文汉化与上下文监控...');
    runNodeScript(cnEngine, ['--brand-title', opts.brandTitle, '--no-kill', '--install-dir', installDir], VENDOR_CN_DIR);
    console.log('[Step 2/3] 正在叠加部署右键“打开存放位置”插件...');
    runNodeScript(revealInstaller, ['--no-kill', '--install-dir', installDir], VENDOR_REVEAL_DIR);
    console.log('[Step 3/3] 正在叠加挂载 Kupa CN Toolkit 悬浮控制窗...');
    runNodeScript(DESKTOP_INSTALLER, ['--install', '--no-kill'], PLUGIN_ROOT);

    const { preloadCode, mainCode } = validatePreloadAndMainSyntax(asarPath);
    if (!preloadCode.includes(CN_MARKER) || !preloadCode.includes(REVEAL_MARKER) || !preloadCode.includes(KUPADESK_BRIDGE_MARKER) || !mainCode.includes(KUPADESK_LOADER_MARKER)) {
      throw new Error('安装校验未通过：未同时检测到汉化、右键与 Kupa CN Toolkit 桌面挂载标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      brandTitle: opts.brandTitle,
      desiredCn: true,
      desiredReveal: true,
      desiredKupadesk: true,
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log(`[√] 校验通过！当前版本 ${ver || 'unknown'} 已同时启用中文汉化、右键插件与 Kupa CN Toolkit 悬浮控制窗。`);
  } else if (opts.action === 'install-cn') {
    const hadKupadesk = hasMarkerInAsarFile(asarPath, 'dist/preload.js', KUPADESK_BRIDGE_MARKER);
    removeStaleBackupIfUpdated(resourcesDir);
    console.log('[执行] 正在部署中文汉化与上下文监控...');
    runNodeScript(cnEngine, ['--brand-title', opts.brandTitle, '--no-kill', '--install-dir', installDir], VENDOR_CN_DIR);
    if (hadKupadesk) {
      console.log('[叠加] 检测到此前已挂载顶部控制窗，正在重新叠加 Kupa CN Toolkit 引导器...');
      runNodeScript(DESKTOP_INSTALLER, ['--install', '--no-kill'], PLUGIN_ROOT);
    }

    const { preloadCode } = validatePreloadAndMainSyntax(asarPath);
    if (!preloadCode.includes(CN_MARKER)) {
      throw new Error('安装校验未通过：未检测到汉化标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      brandTitle: opts.brandTitle,
      desiredCn: true,
      desiredReveal: preloadCode.includes(REVEAL_MARKER),
      desiredKupadesk: preloadCode.includes(KUPADESK_BRIDGE_MARKER),
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log(`[√] 校验通过！当前版本 ${ver || 'unknown'} 中文汉化已生效。`);
  } else if (opts.action === 'install-reveal') {
    console.log('[执行] 正在安装右键“打开存放位置”插件...');
    runNodeScript(revealInstaller, ['--no-kill', '--install-dir', installDir], VENDOR_REVEAL_DIR);

    const { preloadCode } = validatePreloadAndMainSyntax(asarPath);
    if (!preloadCode.includes(REVEAL_MARKER)) {
      throw new Error('安装校验未通过：未检测到右键插件标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      desiredReveal: true,
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log('[√] 校验通过！右键“打开存放位置”插件已生效。');
  } else if (opts.action === 'uninstall-reveal') {
    console.log('[执行] 正在卸载右键“打开存放位置”插件...');
    runNodeScript(revealInstaller, ['--uninstall', '--no-kill', '--install-dir', installDir], VENDOR_REVEAL_DIR);

    const { preloadCode } = validatePreloadAndMainSyntax(asarPath);
    if (preloadCode.includes(REVEAL_MARKER)) {
      throw new Error('卸载校验未通过：仍检测到右键插件标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      desiredReveal: false,
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log('[√] 校验通过！右键“打开存放位置”插件已移除。');
  } else if (opts.action === 'install-kupadesk') {
    console.log('[执行] 正在挂载 Kupa CN Toolkit 悬浮控制窗...');
    runNodeScript(DESKTOP_INSTALLER, ['--install', '--no-kill'], PLUGIN_ROOT);

    const { preloadCode, mainCode } = validatePreloadAndMainSyntax(asarPath);
    if (!preloadCode.includes(KUPADESK_BRIDGE_MARKER) || !mainCode.includes(KUPADESK_LOADER_MARKER)) {
      throw new Error('挂载校验未通过：未检测到 Kupa CN Toolkit 桌面引导标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      desiredKupadesk: true,
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log('[√] 校验通过！Kupa CN Toolkit 悬浮控制窗已挂载。');
  } else if (opts.action === 'uninstall-kupadesk') {
    console.log('[执行] 正在移除 Kupa CN Toolkit 悬浮控制窗...');
    runNodeScript(DESKTOP_INSTALLER, ['--uninstall', '--no-kill'], PLUGIN_ROOT);

    const { preloadCode, mainCode } = validatePreloadAndMainSyntax(asarPath);
    if (preloadCode.includes(KUPADESK_BRIDGE_MARKER) || mainCode.includes(KUPADESK_LOADER_MARKER)) {
      throw new Error('移除校验未通过：仍检测到 Kupa CN Toolkit 桌面挂载标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      desiredKupadesk: false,
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log('[√] 校验通过！Kupa CN Toolkit 悬浮控制窗已移除。');
  } else if (opts.action === 'restore-official') {
    if (fs.existsSync(bakPath)) {
      console.log('[执行] 正在从 app.asar.bak 还原官方原版英文客户端...');
      runNodeScript(cnEngine, ['--huifu', '--no-kill', '--install-dir', installDir], VENDOR_CN_DIR);
    } else {
      if (hasMarkerInAsarFile(asarPath, 'dist/preload.js', KUPADESK_BRIDGE_MARKER)) {
        runNodeScript(DESKTOP_INSTALLER, ['--uninstall', '--no-kill'], PLUGIN_ROOT);
      }
      if (hasMarkerInAsarFile(asarPath, 'dist/preload.js', REVEAL_MARKER)) {
        runNodeScript(revealInstaller, ['--uninstall', '--no-kill', '--install-dir', installDir], VENDOR_REVEAL_DIR);
      }
    }

    const { preloadCode } = validatePreloadAndMainSyntax(asarPath);
    if (preloadCode.includes(CN_MARKER) || preloadCode.includes(REVEAL_MARKER) || preloadCode.includes(KUPADESK_BRIDGE_MARKER)) {
      throw new Error('还原校验未通过：app.asar 中仍残留补丁标记');
    }
    const ver = readAsarPackageVersion(asarPath);
    writeState({
      desiredCn: false,
      desiredReveal: false,
      desiredKupadesk: false,
      lastAction: opts.action,
      lastActionAt: new Date().toISOString(),
      lastClientVersion: ver,
    }, dataDir);
    console.log(`[√] 还原成功！当前版本 ${ver || 'unknown'} 已恢复为官方原版英文状态。`);
  }

  if (!opts.noKill && wasRunning) {
    relaunchApp(installDir);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error('[错误]', err && err.message ? err.message : String(err));
    process.exit(1);
  }
}

module.exports = {
  parseArgs,
  main,
};

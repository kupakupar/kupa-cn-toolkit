'use strict';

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
    spawnWin32DetachedScript
} = require('./install');

const DEFAULT_CN_DIR = path.resolve(__dirname, '..', 'antigravity-desktop-cn');
const CN_MARKER = '__ANTIGRAVITY_CHINESE_LOCALIZATION_START__';
const PLUGIN_MARKER = '__AG_FILE_REVEAL_PLUGIN_START__';

function readAsarPackageVersion(asarPath) {
    try {
        const buf = AsarArchive.readFile(asarPath, 'package.json');
        return buf ? JSON.parse(buf.toString('utf8')).version || '' : '';
    } catch (_e) {
        return '';
    }
}

function hasMarkerInAsarPreload(asarPath, marker) {
    try {
        const buf = AsarArchive.readFile(asarPath, 'dist/preload.js');
        return Boolean(buf && buf.toString('utf8').includes(marker));
    } catch (_e) {
        return false;
    }
}

function removeStaleBackupIfUpdated(resourcesDir) {
    const asarPath = path.join(resourcesDir, 'app.asar');
    const bakPath = path.join(resourcesDir, 'app.asar.bak');
    if (!fs.existsSync(asarPath) || !fs.existsSync(bakPath)) return;

    // If official update overwrote app.asar (no CN marker), drop any leftover older .bak
    // so localization_engine.js backs up the newly updated app.asar instead of reverting it.
    if (!hasMarkerInAsarPreload(asarPath, CN_MARKER)) {
        const curVer = readAsarPackageVersion(asarPath);
        const bakVer = readAsarPackageVersion(bakPath);
        console.log(`[检测] 发现官方新版本 app.asar (${curVer || 'unknown'}) 与旧备份 app.asar.bak (${bakVer || 'unknown'})，清理旧备份以防降级...`);
        fs.unlinkSync(bakPath);
    }
}

function tryPullCnRepo(cnDir) {
    if (!fs.existsSync(path.join(cnDir, '.git'))) {
        console.log('[跳过] 当前汉化目录不含 .git 仓库，直接使用随包附带的汉化版本。');
        return;
    }
    console.log('[检查更新] 正在检查 antigravity-desktop-cn 远程更新...');
    const res = child_process.spawnSync('git', ['pull', '--ff-only'], {
        cwd: cnDir,
        encoding: 'utf8'
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.status !== 0) {
        console.warn('[警告] git pull 未能快进更新，将继续使用本地已有汉化包版本。');
    }
}

function runNodeScript(scriptPath, scriptArgs, cwd) {
    const res = child_process.spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
        cwd,
        encoding: 'utf8'
    });
    if (res.stdout) console.log(res.stdout.trimEnd());
    if (res.stderr) console.error(res.stderr.trimEnd());
    if (res.status !== 0) {
        throw new Error(`执行失败 (${path.basename(scriptPath)}, exit=${res.status})`);
    }
}

function main() {
    const args = process.argv.slice(2);
    let autoRestart = false;
    let dryRun = false;
    let noKill = false;
    let updateCn = false;
    let delayMs = 0;
    let logFile = '';
    let brandTitle = 'english';
    let manualDir = '';
    let cnDir = DEFAULT_CN_DIR;

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--auto-restart') autoRestart = true;
        else if (args[i] === '--dry-run') dryRun = true;
        else if (args[i] === '--no-kill') noKill = true;
        else if (args[i] === '--update-cn') updateCn = true;
        else if (args[i] === '--delay') delayMs = Math.max(0, Number(args[++i]) || 0);
        else if (args[i] === '--log') logFile = args[++i] || '';
        else if (args[i] === '--brand-title') brandTitle = args[++i] || 'english';
        else if (args[i] === '--install-dir') manualDir = args[++i] || '';
        else if (args[i] === '--cn-dir') cnDir = path.resolve(args[++i] || DEFAULT_CN_DIR);
    }

    if (!autoRestart) {
        setupLogger(logFile);
    }

    const cnEngine = path.join(cnDir, 'localization_engine.js');
    const pluginInstaller = path.join(__dirname, 'install.js');
    if (!fs.existsSync(cnEngine)) {
        throw new Error(`未找到汉化引擎: ${cnEngine}`);
    }

    const installDir = detectInstallationDir(manualDir);
    const resourcesDir = resolveResourcesDir(installDir);
    const asarPath = path.join(resourcesDir, 'app.asar');
    fs.accessSync(resourcesDir, fs.constants.W_OK | fs.constants.X_OK);
    fs.accessSync(asarPath, fs.constants.R_OK | fs.constants.W_OK);

    // Preflight syntax check on local plugin script before touching Antigravity
    const pluginSrc = fs.readFileSync(path.join(__dirname, 'file_reveal_plugin.js'), 'utf8');
    new vm.Script(pluginSrc, { filename: 'file_reveal_plugin.js' });

    if (dryRun) {
        const ver = readAsarPackageVersion(asarPath);
        console.log(`[Dry-Run] 客户端版本: ${ver || 'unknown'} (${asarPath})`);
        console.log(`[Dry-Run] 汉化引擎: ${cnEngine}`);
        console.log(`[Dry-Run] 右键插件: ${pluginInstaller}`);
        runNodeScript(cnEngine, ['--check-write', '--install-dir', installDir], cnDir);
        runNodeScript(pluginInstaller, ['--dry-run', '--install-dir', installDir], __dirname);
        return;
    }

    if (autoRestart) {
        const targetLog = logFile || path.join(__dirname, 'reinstall_all.log');
        const effectiveDelay = delayMs > 0 ? delayMs : 6000;
        const childArgs = ['--delay', String(effectiveDelay), '--log', targetLog, '--brand-title', brandTitle];
        if (updateCn) childArgs.push('--update-cn');
        if (manualDir) childArgs.push('--install-dir', manualDir);
        if (cnDir !== DEFAULT_CN_DIR) childArgs.push('--cn-dir', cnDir);
        spawnWin32DetachedScript(__filename, childArgs, targetLog);
        return;
    }

    if (updateCn) {
        tryPullCnRepo(cnDir);
    }

    if (delayMs > 0) {
        console.log(`[等待] 延迟 ${delayMs}ms 后关闭 Antigravity 并安装...`);
        sleepSync(delayMs);
    }

    const wasRunning = isAppRunning();
    if (!noKill && wasRunning) {
        closeAppProcesses(asarPath);
    }

    removeStaleBackupIfUpdated(resourcesDir);

    console.log('[Step 1/2] 正在部署 Antigravity 中文汉化与上下文监控...');
    runNodeScript(cnEngine, ['--brand-title', brandTitle, '--no-kill', '--install-dir', installDir], cnDir);

    console.log('[Step 2/2] 正在叠加部署右键“打开存放位置”插件...');
    runNodeScript(pluginInstaller, ['--no-kill', '--install-dir', installDir], __dirname);

    const finalPreload = AsarArchive.readFile(asarPath, 'dist/preload.js').toString('utf8');
    new vm.Script(finalPreload, { filename: 'dist/preload.js' });
    const hasCn = finalPreload.includes(CN_MARKER);
    const hasReveal = finalPreload.includes(PLUGIN_MARKER);
    if (!hasCn || !hasReveal) {
        throw new Error(`安装校验未通过 (hasCn=${hasCn}, hasReveal=${hasReveal})`);
    }
    console.log(`[√] 校验通过！当前版本 ${readAsarPackageVersion(asarPath)} 已同时启用中文汉化与右键“打开存放位置”插件。`);

    if (!noKill && wasRunning) {
        relaunchApp(installDir);
    }
}

try {
    main();
} catch (err) {
    console.error('[错误]', err.message);
    process.exit(1);
}

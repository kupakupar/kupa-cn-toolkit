'use strict';

process.noAsar = true;

const fs = require('fs');
const path = require('path');
const child_process = require('child_process');
const vm = require('vm');

const PLUGIN_START = "'__AG_FILE_REVEAL_PLUGIN_START__';";
const PLUGIN_END = "'__AG_FILE_REVEAL_PLUGIN_END__';";
const HOOK_START = '/* __AG_FILE_REVEAL_HOOK_START__ */';
const HOOK_END = '/* __AG_FILE_REVEAL_HOOK_END__ */';
const HOOK_PREFIX = `${HOOK_START} ((items) => { const __agOrigInvoke = (items) => `;
const HOOK_SUFFIX = `; return typeof globalThis.__agFileRevealWrapContextMenu === 'function' ? globalThis.__agFileRevealWrapContextMenu(items, __agOrigInvoke) : __agOrigInvoke(items); }) ${HOOK_END}`;

class AsarArchive {
    static align4(n) {
        return (n + 3) & ~3;
    }

    static readHeader(asarPath) {
        const fd = fs.openSync(asarPath, 'r');
        try {
            const sizeBuf = Buffer.alloc(8);
            fs.readSync(fd, sizeBuf, 0, 8, 0);
            const headerSize = sizeBuf.readUInt32LE(4);
            const headerBuf = Buffer.alloc(headerSize);
            fs.readSync(fd, headerBuf, 0, headerSize, 8);
            const jsonLen = headerBuf.readUInt32LE(4);
            const jsonStr = headerBuf.slice(8, 8 + jsonLen).toString('utf8');
            const header = JSON.parse(jsonStr);
            const baseOffset = 8 + headerSize;
            return { header, baseOffset };
        } finally {
            fs.closeSync(fd);
        }
    }

    static createHeaderBuffer(headerJson) {
        const jsonBuf = Buffer.from(headerJson, 'utf8');
        const jsonLen = jsonBuf.length;
        const alignedJsonLen = this.align4(jsonLen);
        const headerPayloadSize = 4 + alignedJsonLen;
        const headerBuf = Buffer.alloc(4 + headerPayloadSize);
        headerBuf.writeUInt32LE(headerPayloadSize, 0);
        headerBuf.writeUInt32LE(jsonLen, 4);
        jsonBuf.copy(headerBuf, 8);

        const sizeBuf = Buffer.alloc(8);
        sizeBuf.writeUInt32LE(4, 0);
        sizeBuf.writeUInt32LE(headerBuf.length, 4);
        return Buffer.concat([sizeBuf, headerBuf]);
    }

    static readFile(sourceAsar, relPath) {
        const { header, baseOffset } = this.readHeader(sourceAsar);
        const parts = relPath.replace(/\\/g, '/').split('/');
        let cur = header.files;
        for (const p of parts) {
            if (!cur || !cur[p]) return null;
            cur = cur[p].files ? cur[p].files : cur[p];
        }
        if (cur.unpacked) {
            const unpackedPath = path.join(`${sourceAsar}.unpacked`, ...parts);
            return fs.existsSync(unpackedPath) ? fs.readFileSync(unpackedPath) : null;
        }
        if (cur.offset === undefined || cur.size === undefined) return null;
        const fd = fs.openSync(sourceAsar, 'r');
        try {
            const buf = Buffer.alloc(Number(cur.size));
            fs.readSync(fd, buf, 0, buf.length, baseOffset + parseInt(cur.offset, 10));
            return buf;
        } finally {
            fs.closeSync(fd);
        }
    }

    static patchArchive(sourceAsar, targetAsar, filePatches) {
        const { header, baseOffset } = this.readHeader(sourceAsar);
        const srcFd = fs.openSync(sourceAsar, 'r');
        let destFd = null;
        try {
            const fileEntries = [];
            const walk = (dir, prefix) => {
                for (const [name, entry] of Object.entries(dir)) {
                    const fullPath = prefix ? `${prefix}/${name}` : name;
                    if (entry.files) walk(entry.files, fullPath);
                    else fileEntries.push({ path: fullPath, entry });
                }
            };
            walk(header.files, '');

            const packedFiles = fileEntries.filter((f) => !f.entry.unpacked && f.entry.offset !== undefined);
            packedFiles.sort((a, b) => parseInt(a.entry.offset, 10) - parseInt(b.entry.offset, 10));

            for (const item of packedFiles) {
                item.oldOffset = parseInt(item.entry.offset, 10);
                item.oldSize = Number(item.entry.size);
                const patch = filePatches[item.path];
                if (patch !== undefined && patch !== null) {
                    const patchBuf = Buffer.isBuffer(patch) ? patch : Buffer.from(patch, 'utf8');
                    item.patchBuffer = patchBuf;
                    item.entry.size = patchBuf.length;
                }
            }

            let currentOffset = BigInt(0);
            for (const item of packedFiles) {
                item.entry.offset = currentOffset.toString();
                currentOffset += BigInt(item.entry.size);
            }

            const newHeaderBuf = this.createHeaderBuffer(JSON.stringify(header));
            destFd = fs.openSync(targetAsar, 'w');
            fs.writeSync(destFd, newHeaderBuf, 0, newHeaderBuf.length, 0);

            let writePos = newHeaderBuf.length;
            const copyBufSize = 256 * 1024;
            const copyBuf = Buffer.alloc(copyBufSize);

            for (const item of packedFiles) {
                if (item.patchBuffer) {
                    fs.writeSync(destFd, item.patchBuffer, 0, item.patchBuffer.length, writePos);
                    writePos += item.patchBuffer.length;
                } else {
                    let remaining = item.oldSize;
                    let readPos = baseOffset + item.oldOffset;
                    while (remaining > 0) {
                        const toRead = Math.min(remaining, copyBufSize);
                        fs.readSync(srcFd, copyBuf, 0, toRead, readPos);
                        fs.writeSync(destFd, copyBuf, 0, toRead, writePos);
                        readPos += toRead;
                        writePos += toRead;
                        remaining -= toRead;
                    }
                }
            }
        } finally {
            if (srcFd) fs.closeSync(srcFd);
            if (destFd) fs.closeSync(destFd);
        }
    }
}

function removeMarkedBlocks(content, startMarker, endMarker) {
    let result = content;
    while (true) {
        const startIdx = result.indexOf(startMarker);
        if (startIdx === -1) break;
        const endIdx = result.indexOf(endMarker, startIdx + startMarker.length);
        if (endIdx === -1) break;
        const cutStart = startIdx > 0 && result[startIdx - 1] === '\n' ? startIdx - 1 : startIdx;
        let cutEnd = endIdx + endMarker.length;
        if (result[cutEnd] === '\r') cutEnd++;
        if (result[cutEnd] === '\n') cutEnd++;
        result = result.slice(0, cutStart) + result.slice(cutEnd);
    }
    return result;
}

function unpatchPreloadContent(rawContent) {
    let content = removeMarkedBlocks(rawContent, PLUGIN_START, PLUGIN_END);
    while (true) {
        const startIdx = content.indexOf(HOOK_PREFIX);
        if (startIdx === -1) break;
        const endIdx = content.indexOf(HOOK_SUFFIX, startIdx + HOOK_PREFIX.length);
        if (endIdx === -1) break;
        const origExpr = content.slice(startIdx + HOOK_PREFIX.length, endIdx);
        content = content.slice(0, startIdx) + '(items) => ' + origExpr + content.slice(endIdx + HOOK_SUFFIX.length);
    }
    return content;
}

function patchPreloadContent(rawContent, pluginSource) {
    const clean = unpatchPreloadContent(rawContent);
    const pattern = /^([ \t]*)showContextMenu:\s*\(items\)\s*=>\s*(.+?),(\r?\n|$)/m;
    const match = pattern.exec(clean);
    if (!match) {
        throw new Error('未能在 dist/preload.js 中定位到 showContextMenu 注入点');
    }
    const indent = match[1];
    const origExpr = match[2];
    const lineEnd = match[3];
    const replacement = `${indent}showContextMenu: ${HOOK_PREFIX}${origExpr}${HOOK_SUFFIX},${lineEnd}`;
    const hooked = clean.slice(0, match.index) + replacement + clean.slice(match.index + match[0].length);
    const trimmedHooked = hooked.endsWith('\n') ? hooked : hooked + '\n';
    return trimmedHooked + pluginSource + '\n';
}

function detectInstallationDir(manualDir) {
    const hasAsar = (dir) => (
        fs.existsSync(path.join(dir, 'resources', 'app.asar')) ||
        fs.existsSync(path.join(dir, 'Contents', 'Resources', 'app.asar')) ||
        fs.existsSync(path.join(dir, 'app.asar'))
    );

    if (manualDir) {
        const resolved = path.resolve(manualDir);
        if (fs.existsSync(resolved)) {
            if (fs.statSync(resolved).isFile() && resolved.endsWith('app.asar')) {
                return path.dirname(resolved);
            }
            return resolved;
        }
        throw new Error(`手动指定的目录不存在: ${manualDir}`);
    }

    const candidates = [];
    const addCandidate = (p) => {
        if (p) candidates.push(path.resolve(p));
    };
    addCandidate(process.env.ANTIGRAVITY_INSTALL_DIR);
    addCandidate(process.env.ANTIGRAVITY_HOME);

    if (process.platform === 'win32') {
        const localAppData = process.env.LOCALAPPDATA;
        if (localAppData) {
            addCandidate(path.join(localAppData, 'Programs', 'antigravity'));
            addCandidate(path.join(localAppData, 'antigravity'));
        }
        addCandidate('C:\\Program Files\\Antigravity');
        addCandidate('C:\\Program Files (x86)\\Antigravity');
        const roots = [
            'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
            'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
            'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
        ];
        for (const root of roots) {
            try {
                const out = child_process.execSync(`reg query "${root}" /s /f Antigravity /d`, {
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'ignore']
                });
                for (const line of out.split(/\r?\n/)) {
                    const m = line.match(/^\s*(InstallLocation|DisplayIcon)\s+REG_\w+\s+(.+)$/i);
                    if (!m) continue;
                    let val = m[2].trim().replace(/^"|"$/g, '');
                    if (/Antigravity\.exe/i.test(val)) val = path.dirname(val);
                    addCandidate(val);
                }
            } catch (_e) {}
        }
    } else if (process.platform === 'darwin') {
        addCandidate('/Applications/Antigravity.app');
        if (process.env.HOME) addCandidate(path.join(process.env.HOME, 'Applications', 'Antigravity.app'));
    } else {
        if (process.env.HOME) addCandidate(path.join(process.env.HOME, '.local', 'share', 'antigravity'));
        addCandidate('/opt/Antigravity');
        addCandidate('/usr/lib/antigravity');
    }

    for (const c of candidates) {
        if (fs.existsSync(c) && hasAsar(c)) return c;
    }
    throw new Error('未能自动检测到 Antigravity 安装目录，请使用 --install-dir 指定路径');
}

function resolveResourcesDir(installDir) {
    const tries = [
        path.join(installDir, 'resources'),
        path.join(installDir, 'Contents', 'Resources'),
        installDir
    ];
    for (const dir of tries) {
        if (fs.existsSync(path.join(dir, 'app.asar'))) return dir;
    }
    throw new Error(`未能在 ${installDir} 下找到 resources/app.asar`);
}

function isAppRunning() {
    try {
        if (process.platform === 'win32') {
            const out = child_process.execSync('tasklist /fi "imagename eq Antigravity.exe" /nh', {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore']
            });
            return out.toLowerCase().includes('antigravity.exe');
        }
        const out = child_process.execSync('pgrep -fi antigravity', {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore']
        });
        return out.trim().length > 0;
    } catch (_e) {
        return false;
    }
}

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isFileUnlocked(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r+');
        fs.closeSync(fd);
        return true;
    } catch (_e) {
        return false;
    }
}

function closeAppProcesses(asarPath) {
    console.log('[1/3] 检测到 Antigravity 正在运行，正在关闭以释放 app.asar 文件锁...');
    if (process.platform === 'win32') {
        try {
            child_process.execSync('taskkill /f /im Antigravity.exe /t >nul 2>nul', { stdio: 'ignore' });
        } catch (_e) {}
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
            if (!isAppRunning() && (!asarPath || isFileUnlocked(asarPath))) {
                return;
            }
            sleepSync(250);
        }
        return;
    }
    try {
        child_process.execSync('pkill -TERM -fi Antigravity', { stdio: 'ignore' });
        sleepSync(2000);
    } catch (_e) {}
}

function relaunchApp(installDir) {
    console.log('[3/3] 正在重新启动 Antigravity...');
    if (process.platform === 'win32') {
        const exePath = path.join(installDir, 'Antigravity.exe');
        if (fs.existsSync(exePath)) {
            child_process.spawn('cmd.exe', ['/c', 'start', '', exePath], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true
            }).unref();
            return true;
        }
    } else if (process.platform === 'darwin') {
        const appPath = installDir.endsWith('.app') ? installDir : path.resolve(installDir, '..', '..');
        child_process.spawn('open', [appPath], { detached: true, stdio: 'ignore' }).unref();
        return true;
    }
    return false;
}

function setupLogger(logFile) {
    if (!logFile) return () => {};
    const absLog = path.resolve(logFile);
    fs.mkdirSync(path.dirname(absLog), { recursive: true });
    fs.writeFileSync(absLog, `[${new Date().toISOString()}] 启动自动化安装日志\n`, 'utf8');
    const appendLine = (prefix, args) => {
        const line = `[${new Date().toISOString()}] ${prefix}${args.map(String).join(' ')}\n`;
        try { fs.appendFileSync(absLog, line, 'utf8'); } catch (_e) {}
    };
    const origLog = console.log.bind(console);
    const origErr = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    console.log = (...a) => { appendLine('', a); origLog(...a); };
    console.error = (...a) => { appendLine('[ERR] ', a); origErr(...a); };
    console.warn = (...a) => { appendLine('[WARN] ', a); origWarn(...a); };
    return () => {};
}

function spawnWin32DetachedScript(scriptPath, childArgs, logFile) {
    if (process.platform !== 'win32') {
        throw new Error('--auto-restart 当前仅针对 Windows 脱离进程树重启设计');
    }
    const quoteCmdArg = (arg) => `"${String(arg).replace(/"/g, '\\"')}"`;
    const allArgs = [scriptPath, ...childArgs];
    const commandLine = `${quoteCmdArg(process.execPath)} ${allArgs.map(quoteCmdArg).join(' ')}`;
    const psScript = [
        "$ProgressPreference = 'SilentlyContinue'",
        '$si = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root\\cimv2 -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
        `$cmd = @'\n${commandLine}\n'@`,
        '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $si }',
        'if ($res.ReturnValue -ne 0) { throw ("Win32_Process.Create failed with code " + $res.ReturnValue) }',
        'Write-Output $res.ProcessId'
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

    const pidOut = child_process.execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8' }
    ).trim();
    console.log(`[已调度] 独立后台安装进程已启动 (PID: ${pidOut})`);
    if (logFile) {
        console.log(`[日志] 安装日志将写入: ${logFile}`);
    }
    return pidOut;
}

function spawnDetachedAutoRestart({ uninstall, delayMs, manualDir, logFile }) {
    const childArgs = ['--delay', String(delayMs), '--log', logFile];
    if (uninstall) childArgs.push('--uninstall');
    if (manualDir) childArgs.push('--install-dir', manualDir);
    return spawnWin32DetachedScript(path.join(__dirname, 'install.js'), childArgs, logFile);
}

function replaceFileWithRetry(tempPath, targetPath) {
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            if (fs.existsSync(targetPath)) {
                fs.unlinkSync(targetPath);
            }
            fs.renameSync(tempPath, targetPath);
            return;
        } catch (err) {
            lastErr = err;
            try {
                fs.copyFileSync(tempPath, targetPath);
                try { fs.unlinkSync(tempPath); } catch (_e) {}
                return;
            } catch (copyErr) {
                lastErr = copyErr;
            }
            sleepSync(400);
        }
    }
    throw lastErr;
}

function main() {
    const args = process.argv.slice(2);
    let uninstall = false;
    let noKill = false;
    let checkWrite = false;
    let dryRun = false;
    let autoRestart = false;
    let delayMs = 0;
    let logFile = '';
    let manualDir = '';

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--uninstall') uninstall = true;
        else if (args[i] === '--no-kill') noKill = true;
        else if (args[i] === '--check-write') checkWrite = true;
        else if (args[i] === '--dry-run') dryRun = true;
        else if (args[i] === '--auto-restart') autoRestart = true;
        else if (args[i] === '--delay') delayMs = Math.max(0, Number(args[++i]) || 0);
        else if (args[i] === '--log') logFile = args[++i] || '';
        else if (args[i] === '--install-dir') manualDir = args[++i] || '';
    }

    if (!autoRestart) {
        setupLogger(logFile);
    }

    const installDir = detectInstallationDir(manualDir);
    const resourcesDir = resolveResourcesDir(installDir);
    const asarPath = path.join(resourcesDir, 'app.asar');

    if (checkWrite) {
        try {
            fs.accessSync(resourcesDir, fs.constants.W_OK | fs.constants.X_OK);
            fs.accessSync(asarPath, fs.constants.R_OK | fs.constants.W_OK);
            process.exit(0);
        } catch (_e) {
            process.exit(2);
        }
    }

    const pluginPath = path.join(__dirname, 'file_reveal_plugin.js');
    const pluginSource = fs.readFileSync(pluginPath, 'utf8');
    new vm.Script(pluginSource, { filename: 'file_reveal_plugin.js' });

    const preloadBuf = AsarArchive.readFile(asarPath, 'dist/preload.js');
    if (!preloadBuf) {
        throw new Error('未能在 app.asar 中读取 dist/preload.js');
    }
    const currentPreload = preloadBuf.toString('utf8');
    const nextPreload = uninstall
        ? unpatchPreloadContent(currentPreload)
        : patchPreloadContent(currentPreload, pluginSource);

    new vm.Script(nextPreload, { filename: 'dist/preload.js' });

    if (dryRun) {
        console.log(`[Dry-Run] 模式: ${uninstall ? '卸载' : '安装'}`);
        console.log(`[Dry-Run] 目标 ASAR: ${asarPath}`);
        console.log(`[Dry-Run] dist/preload.js 语法校验通过 (${Buffer.byteLength(nextPreload, 'utf8')} bytes)`);
        return;
    }

    if (autoRestart) {
        fs.accessSync(resourcesDir, fs.constants.W_OK | fs.constants.X_OK);
        fs.accessSync(asarPath, fs.constants.R_OK | fs.constants.W_OK);
        const targetLog = logFile || path.join(__dirname, 'install.log');
        const effectiveDelay = delayMs > 0 ? delayMs : 5000;
        spawnDetachedAutoRestart({ uninstall, delayMs: effectiveDelay, manualDir, logFile: targetLog });
        return;
    }

    if (delayMs > 0) {
        console.log(`[等待] 延迟 ${delayMs}ms 后执行关闭并写入...`);
        sleepSync(delayMs);
    }

    const wasRunning = isAppRunning();
    if (!noKill && wasRunning) {
        closeAppProcesses(asarPath);
    }

    console.log(`[2/3] 正在${uninstall ? '卸载右键打开存放位置插件' : '写入右键打开存放位置插件'}...`);
    const tempAsarPath = path.join(resourcesDir, 'app.asar.file-reveal.tmp');
    try {
        AsarArchive.patchArchive(asarPath, tempAsarPath, { 'dist/preload.js': nextPreload });
        replaceFileWithRetry(tempAsarPath, asarPath);
    } catch (err) {
        try { if (fs.existsSync(tempAsarPath)) fs.unlinkSync(tempAsarPath); } catch (_e) {}
        throw err;
    }

    if (process.platform === 'darwin') {
        const appBundle = installDir.endsWith('.app') ? installDir : path.resolve(resourcesDir, '..', '..');
        try {
            child_process.execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' });
        } catch (e) {
            console.warn('[警告] macOS 自签名提示:', e.message);
        }
    }

    console.log(`[√] ${uninstall ? '插件已成功卸载' : '插件已成功安装'}！`);
    if (!noKill && wasRunning) {
        relaunchApp(installDir);
    }
}

if (require.main === module) {
    try {
        main();
    } catch (err) {
        console.error('[错误]', err.message);
        process.exit(1);
    }
}

module.exports = {
    AsarArchive,
    patchPreloadContent,
    unpatchPreloadContent,
    detectInstallationDir,
    resolveResourcesDir,
    isAppRunning,
    sleepSync,
    closeAppProcesses,
    relaunchApp,
    setupLogger,
    spawnWin32DetachedScript
};

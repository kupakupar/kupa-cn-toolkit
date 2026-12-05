'use strict';

process.noAsar = true;

const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { atomicWriteJsonSync, readJsonSafeSync } = require('./atomic-fs.cjs');
const { detectInstallationDir } = require('./runtime-config.cjs');
const { encodePsUtf8Base64, runWindowsPowerShell, runWindowsPowerShellAsync } = require('./win-process.cjs');

const CDP_FLAG = '--remote-debugging-port=0';
const CDP_FLAG_TEST_RE = /(?:^|\s)--remote-debugging-port(?:=\d+)?(?=\s|$)/i;
const CDP_FLAG_STRIP_RE = /(?:^|\s)--remote-debugging-port(?:=\d+)?(?=\s|$)/gi;
const DEDICATED_SHORTCUT_BASENAME = 'Antigravity (Kupa CN)';

function getShortcutLedgerPath(options = {}) {
  if (options && typeof options.ledgerPath === 'string' && options.ledgerPath.trim()) {
    return options.ledgerPath.trim();
  }
  const baseDir =
    process.env.KUPA_DATA_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'kupa-cn-toolkit');
  return path.join(baseDir, 'cdp-shortcuts-ledger.json');
}

function normalizeLedgerKey(filePath) {
  const s = String(filePath || '').trim();
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function readShortcutLedger(options = {}) {
  try {
    const p = getShortcutLedgerPath(options);
    const res = readJsonSafeSync(p, { fallback: null });
    const raw = res.ok ? res.data : null;
    return {
      modifiedOfficial:
        raw && raw.modifiedOfficial && typeof raw.modifiedOfficial === 'object'
          ? { ...raw.modifiedOfficial }
          : {},
      createdDedicated: Array.isArray(raw?.createdDedicated) ? raw.createdDedicated.map(String) : [],
    };
  } catch {
    return { modifiedOfficial: {}, createdDedicated: [] };
  }
}

function writeShortcutLedger(ledger, options = {}) {
  try {
    const p = getShortcutLedgerPath(options);
    atomicWriteJsonSync(p, ledger);
  } catch {
    // 账本落盘失败不影响主流程
  }
}

function resolveAntigravityExecutable(manualDir = '') {
  const installDir = detectInstallationDir(manualDir || '');
  if (process.platform === 'win32') {
    const exePath = path.join(installDir, 'Antigravity.exe');
    return { installDir, exePath, exists: fs.existsSync(exePath) };
  }
  if (process.platform === 'darwin') {
    const candidates = [
      path.join(installDir, 'Contents', 'MacOS', 'Antigravity'),
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return { installDir, exePath: c, exists: true };
    }
    return { installDir, exePath: candidates[0], exists: false };
  }
  const candidates = [
    path.join(installDir, 'antigravity'),
    path.join(installDir, 'Antigravity'),
    path.join(installDir, 'bin', 'antigravity'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return { installDir, exePath: c, exists: true };
  }
  return { installDir, exePath: candidates[0], exists: false };
}

function stripCdpFlag(args) {
  return String(args || '')
    .replace(CDP_FLAG_STRIP_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function appendCdpFlag(args) {
  const cur = String(args || '').trim();
  if (CDP_FLAG_TEST_RE.test(cur)) return cur;
  return cur ? `${cur} ${CDP_FLAG}` : CDP_FLAG;
}

function buildWindowsShortcutsInspectPayload(customDirs = null) {
  const desktopOverride = customDirs?.desktopDir ? String(customDirs.desktopDir).trim() : '';
  const programsOverride = customDirs?.programsDir ? String(customDirs.programsDir).trim() : '';
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$desktop = [string]$env:KUPA_PS_DESKTOP',
    'if (-not $desktop) { $desktop = [Environment]::GetFolderPath("Desktop") }',
    '$programs = [string]$env:KUPA_PS_PROGRAMS',
    'if (-not $programs) { $programs = [Environment]::GetFolderPath("Programs") }',
    '$dedicated = [string]$env:KUPA_PS_DEDICATED',
    '$ws = New-Object -ComObject WScript.Shell',
    '$defs = @(',
    '  @{ id = "desktop-official"; label = "桌面 Antigravity"; kind = "official"; path = (Join-Path $desktop "Antigravity.lnk") },',
    '  @{ id = "startmenu-official"; label = "开始菜单 Antigravity"; kind = "official"; path = (Join-Path $programs "Antigravity.lnk") },',
    '  @{ id = "desktop-dedicated"; label = "桌面 Antigravity (Kupa CN)"; kind = "dedicated"; path = (Join-Path $desktop ($dedicated + ".lnk")) },',
    '  @{ id = "startmenu-dedicated"; label = "开始菜单 Antigravity (Kupa CN)"; kind = "dedicated"; path = (Join-Path $programs ($dedicated + ".lnk")) }',
    ')',
    '$items = @()',
    'foreach ($d in $defs) {',
    '  $exists = Test-Path -LiteralPath $d.path',
    '  $target = ""',
    '  $args = ""',
    '  if ($exists) {',
    '    try {',
    '      $sc = $ws.CreateShortcut($d.path)',
    '      $target = [string]$sc.TargetPath',
    '      $args = [string]$sc.Arguments',
    '    } catch {}',
    '  }',
    '  $items += [PSCustomObject]@{',
    '    id = $d.id',
    '    label = $d.label',
    '    kind = $d.kind',
    '    path = $d.path',
    '    exists = [bool]$exists',
    '    targetPath = $target',
    '    arguments = $args',
    '  }',
    '}',
    '$out = [PSCustomObject]@{ desktopDir = $desktop; programsDir = $programs; items = $items }',
    'ConvertTo-Json -InputObject $out -Depth 4 -Compress',
  ].join('\n');
  return {
    psScript,
    envVars: {
      KUPA_PS_DESKTOP: desktopOverride,
      KUPA_PS_PROGRAMS: programsOverride,
      KUPA_PS_DEDICATED: DEDICATED_SHORTCUT_BASENAME,
    },
  };
}

function parseWindowsShortcutsOutput(raw, exePath) {
  const parsed = raw ? JSON.parse(raw) : { desktopDir: '', programsDir: '', items: [] };
  const normExe = path.normalize(exePath || '').toLowerCase();
  const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => {
    const args = String(it.arguments || '').trim();
    const targetPath = String(it.targetPath || '').trim();
    const normTarget = targetPath ? path.normalize(targetPath).toLowerCase() : '';
    const matchesExe = Boolean(normExe && normTarget && normTarget === normExe);
    const hasCdpFlag = Boolean(it.exists && CDP_FLAG_TEST_RE.test(args));
    return {
      id: it.id,
      label: it.label,
      kind: it.kind,
      path: it.path,
      exists: Boolean(it.exists),
      targetPath,
      arguments: args,
      matchesExe,
      hasCdpFlag,
    };
  });
  return {
    desktopDir: parsed.desktopDir || '',
    programsDir: parsed.programsDir || '',
    shortcuts: items,
  };
}

function inspectWindowsShortcuts(exePath, customDirs = null) {
  const { psScript, envVars } = buildWindowsShortcutsInspectPayload(customDirs);
  const raw = runWindowsPowerShell(psScript, { envVars });
  return parseWindowsShortcutsOutput(raw, exePath);
}

async function inspectWindowsShortcutsAsync(exePath, customDirs = null) {
  const { psScript, envVars } = buildWindowsShortcutsInspectPayload(customDirs);
  const raw = await runWindowsPowerShellAsync(psScript, { envVars });
  return parseWindowsShortcutsOutput(raw, exePath);
}

function inspectLinuxShortcuts(exePath) {
  const desktopFile = path.join(os.homedir(), '.local', 'share', 'applications', 'antigravity-kupa-cn.desktop');
  const exists = fs.existsSync(desktopFile);
  let hasCdpFlag = false;
  if (exists) {
    try {
      hasCdpFlag = CDP_FLAG_TEST_RE.test(fs.readFileSync(desktopFile, 'utf8'));
    } catch (_e) {}
  }
  return {
    desktopDir: path.dirname(desktopFile),
    programsDir: '',
    shortcuts: [
      {
        id: 'linux-dedicated',
        label: '应用启动器 Antigravity (Kupa CN)',
        kind: 'dedicated',
        path: desktopFile,
        exists,
        targetPath: exePath || '',
        arguments: hasCdpFlag ? CDP_FLAG : '',
        matchesExe: exists,
        hasCdpFlag,
      },
    ],
  };
}

function buildInspectShortcutsResult({ supported, installDir, exePath, exeExists, desktopDir, programsDir, shortcuts, error }) {
  const officialShortcuts = shortcuts.filter((s) => s.kind === 'official' && s.exists);
  const officialConfigured = officialShortcuts.length > 0 && officialShortcuts.every((s) => s.hasCdpFlag);
  const dedicatedConfigured = shortcuts.some((s) => s.kind === 'dedicated' && s.exists && s.hasCdpFlag);
  const anyConfigured = shortcuts.some((s) => s.exists && s.hasCdpFlag);

  return {
    supported,
    platform: process.platform,
    installDir,
    exePath,
    exeExists,
    desktopDir,
    programsDir,
    cdpFlag: CDP_FLAG,
    shortcuts,
    officialConfigured,
    dedicatedConfigured,
    anyConfigured,
    error,
  };
}

function inspectShortcuts(options = {}) {
  let installDir = '';
  let exePath = '';
  let exeExists = false;
  let error = '';

  try {
    const resolved = resolveAntigravityExecutable(options.installDir || '');
    installDir = resolved.installDir;
    exePath = resolved.exePath;
    exeExists = resolved.exists;
  } catch (err) {
    error = err?.message || String(err);
  }

  let desktopDir = '';
  let programsDir = '';
  let shortcuts = [];
  const supported = process.platform === 'win32' || process.platform === 'linux';

  if (!error) {
    try {
      if (process.platform === 'win32') {
        const winRes = inspectWindowsShortcuts(exePath, options.customDirs || null);
        desktopDir = winRes.desktopDir;
        programsDir = winRes.programsDir;
        shortcuts = winRes.shortcuts;
      } else if (process.platform === 'linux') {
        const linRes = inspectLinuxShortcuts(exePath);
        desktopDir = linRes.desktopDir;
        programsDir = linRes.programsDir;
        shortcuts = linRes.shortcuts;
      }
    } catch (err) {
      error = err?.message || String(err);
    }
  }

  return buildInspectShortcutsResult({
    supported,
    installDir,
    exePath,
    exeExists,
    desktopDir,
    programsDir,
    shortcuts,
    error,
  });
}

async function inspectShortcutsAsync(options = {}) {
  let installDir = '';
  let exePath = '';
  let exeExists = false;
  let error = '';

  try {
    const resolved = resolveAntigravityExecutable(options.installDir || '');
    installDir = resolved.installDir;
    exePath = resolved.exePath;
    exeExists = resolved.exists;
  } catch (err) {
    error = err?.message || String(err);
  }

  let desktopDir = '';
  let programsDir = '';
  let shortcuts = [];
  const supported = process.platform === 'win32' || process.platform === 'linux';

  if (!error) {
    try {
      if (process.platform === 'win32') {
        const winRes = await inspectWindowsShortcutsAsync(exePath, options.customDirs || null);
        desktopDir = winRes.desktopDir;
        programsDir = winRes.programsDir;
        shortcuts = winRes.shortcuts;
      } else if (process.platform === 'linux') {
        const linRes = inspectLinuxShortcuts(exePath);
        desktopDir = linRes.desktopDir;
        programsDir = linRes.programsDir;
        shortcuts = linRes.shortcuts;
      }
    } catch (err) {
      error = err?.message || String(err);
    }
  }

  return buildInspectShortcutsResult({
    supported,
    installDir,
    exePath,
    exeExists,
    desktopDir,
    programsDir,
    shortcuts,
    error,
  });
}

function configureShortcuts(options = {}) {
  const before = inspectShortcuts(options);
  if (before.error) {
    throw new Error(before.error);
  }
  if (!before.exePath || !before.exeExists) {
    throw new Error(`未找到 Antigravity 可执行文件: ${before.exePath || '(空)'}`);
  }

  const createDedicated = options.createDedicated !== false;

  if (process.platform === 'win32') {
    const desktopOverride = options.customDirs?.desktopDir ? String(options.customDirs.desktopDir).trim() : '';
    const programsOverride = options.customDirs?.programsDir ? String(options.customDirs.programsDir).trim() : '';
    const psScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$exePath = [string]$env:KUPA_PS_EXE',
      '$workDir = [string]$env:KUPA_PS_WORKDIR',
      '$flag = [string]$env:KUPA_PS_FLAG',
      '$dedicated = [string]$env:KUPA_PS_DEDICATED',
      '$desktop = [string]$env:KUPA_PS_DESKTOP',
      'if (-not $desktop) { $desktop = [Environment]::GetFolderPath("Desktop") }',
      '$programs = [string]$env:KUPA_PS_PROGRAMS',
      'if (-not $programs) { $programs = [Environment]::GetFolderPath("Programs") }',
      `$createDedicated = ${createDedicated ? '$true' : '$false'}`,
      '$ws = New-Object -ComObject WScript.Shell',
      '$updated = @()',
      '$created = @()',
      '$officialPaths = @((Join-Path $desktop "Antigravity.lnk"), (Join-Path $programs "Antigravity.lnk"))',
      'foreach ($p in $officialPaths) {',
      '  if (Test-Path -LiteralPath $p) {',
      '    $sc = $ws.CreateShortcut($p)',
      '    $target = [string]$sc.TargetPath',
      '    if ($target -and ([System.IO.Path]::GetFullPath($target).ToLowerInvariant() -eq [System.IO.Path]::GetFullPath($exePath).ToLowerInvariant())) {',
      '      $curArgs = [string]$sc.Arguments',
      '      if ($curArgs -notmatch "(?:^|\\s)--remote-debugging-port(?:=\\d+)?(?:\\s|$)") {',
      '        $sc.Arguments = if ([string]::IsNullOrWhiteSpace($curArgs)) { $flag } else { ($curArgs.Trim() + " " + $flag) }',
      '        $sc.Save()',
      '        $updated += $p',
      '      }',
      '    }',
      '  }',
      '}',
      'if ($createDedicated) {',
      '  $targets = @()',
      '  if ($desktop -and (Test-Path -LiteralPath $desktop)) { $targets += (Join-Path $desktop ($dedicated + ".lnk")) }',
      '  if ($programs -and (Test-Path -LiteralPath $programs)) { $targets += (Join-Path $programs ($dedicated + ".lnk")) }',
      '  foreach ($dp in $targets) {',
      '    $existed = Test-Path -LiteralPath $dp',
      '    $sc = $ws.CreateShortcut($dp)',
      '    $sc.TargetPath = $exePath',
      '    $sc.Arguments = $flag',
      '    $sc.WorkingDirectory = $workDir',
      '    $sc.IconLocation = ($exePath + ",0")',
      '    $sc.Description = "Antigravity (Kupa CN Toolkit)"',
      '    $sc.Save()',
      '    if ($existed) { $updated += $dp } else { $created += $dp }',
      '  }',
      '}',
      'ConvertTo-Json -InputObject ([PSCustomObject]@{ updated = $updated; created = $created }) -Depth 3 -Compress',
    ].join('\n');

    const raw = runWindowsPowerShell(psScript, {
      envVars: {
        KUPA_PS_EXE: before.exePath,
        KUPA_PS_WORKDIR: path.dirname(before.exePath),
        KUPA_PS_FLAG: CDP_FLAG,
        KUPA_PS_DEDICATED: DEDICATED_SHORTCUT_BASENAME,
        KUPA_PS_DESKTOP: desktopOverride,
        KUPA_PS_PROGRAMS: programsOverride,
      },
    });
    const parsed = raw ? JSON.parse(raw) : { updated: [], created: [] };
    const updatedList = Array.isArray(parsed.updated) ? parsed.updated : [];
    const createdList = Array.isArray(parsed.created) ? parsed.created : [];

    // 精确记录本插件改动过的官方快捷方式原参数与新建的专用快捷方式，确保还原时不误删用户原有配置
    const ledger = readShortcutLedger(options);
    for (const item of before.shortcuts || []) {
      if (item.kind === 'official' && item.exists && !item.hasCdpFlag) {
        const key = normalizeLedgerKey(item.path);
        const wasUpdated = updatedList.some((u) => normalizeLedgerKey(u) === key);
        if (wasUpdated && !Object.prototype.hasOwnProperty.call(ledger.modifiedOfficial, key)) {
          ledger.modifiedOfficial[key] = {
            path: item.path,
            originalArgs: String(item.arguments || ''),
          };
        }
      }
    }
    for (const cp of createdList) {
      const key = normalizeLedgerKey(cp);
      if (!ledger.createdDedicated.some((x) => normalizeLedgerKey(x) === key)) {
        ledger.createdDedicated.push(cp);
      }
    }
    writeShortcutLedger(ledger, options);

    const status = inspectShortcuts(options);
    return {
      ok: true,
      updated: updatedList,
      created: createdList,
      status,
      message: '已为 Antigravity 快捷方式写入 --remote-debugging-port=0，并创建独立防覆盖快捷方式「Antigravity (Kupa CN)」。',
    };
  }

  if (process.platform === 'linux') {
    const appsDir = path.join(os.homedir(), '.local', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const desktopFile = path.join(appsDir, 'antigravity-kupa-cn.desktop');
    const existed = fs.existsSync(desktopFile);
    const content = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Antigravity (Kupa CN)',
      'Comment=Launch Antigravity with Kupa CN Toolkit CDP Runtime Mode',
      `Exec="${before.exePath}" ${CDP_FLAG} %F`,
      'Terminal=false',
      'Categories=Development;IDE;',
      '',
    ].join('\n');
    fs.writeFileSync(desktopFile, content, 'utf8');
    if (!existed) {
      const ledger = readShortcutLedger(options);
      if (!ledger.createdDedicated.includes(desktopFile)) {
        ledger.createdDedicated.push(desktopFile);
        writeShortcutLedger(ledger, options);
      }
    }
    const status = inspectShortcuts(options);
    return {
      ok: true,
      updated: existed ? [desktopFile] : [],
      created: existed ? [] : [desktopFile],
      status,
      message: '已创建 Linux 桌面启动项 Antigravity (Kupa CN)。',
    };
  }

  throw new Error('macOS 请使用终端命令启动：open -a Antigravity --args --remote-debugging-port=0');
}

function restoreShortcuts(options = {}) {
  const before = inspectShortcuts(options);
  if (before.error) {
    throw new Error(before.error);
  }
  const ledger = readShortcutLedger(options);
  const hasLedgerRecords =
    Object.keys(ledger.modifiedOfficial).length > 0 || ledger.createdDedicated.length > 0;

  if (process.platform === 'win32') {
    const desktopOverride = options.customDirs?.desktopDir ? String(options.customDirs.desktopDir).trim() : '';
    const programsOverride = options.customDirs?.programsDir ? String(options.customDirs.programsDir).trim() : '';
    const restorePlanJson = JSON.stringify({
      hasLedger: hasLedgerRecords,
      modifiedOfficial: Object.values(ledger.modifiedOfficial || {}),
      createdDedicated: ledger.createdDedicated || [],
    });
    const psScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$dedicated = [string]$env:KUPA_PS_DEDICATED',
      '$desktop = [string]$env:KUPA_PS_DESKTOP',
      'if (-not $desktop) { $desktop = [Environment]::GetFolderPath("Desktop") }',
      '$programs = [string]$env:KUPA_PS_PROGRAMS',
      'if (-not $programs) { $programs = [Environment]::GetFolderPath("Programs") }',
      '$plan = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$env:KUPA_PS_PLAN_B64)) | ConvertFrom-Json',
      '$ws = New-Object -ComObject WScript.Shell',
      '$restored = @()',
      '$removed = @()',
      '$officialPaths = @((Join-Path $desktop "Antigravity.lnk"), (Join-Path $programs "Antigravity.lnk"))',
      'foreach ($p in $officialPaths) {',
      '  if (-not (Test-Path -LiteralPath $p)) { continue }',
      '  $rec = $null',
      '  foreach ($m in @($plan.modifiedOfficial)) {',
      '    if ($m -and $m.path -and ($m.path.ToLowerInvariant() -eq $p.ToLowerInvariant())) { $rec = $m; break }',
      '  }',
      '  if ($plan.hasLedger -and (-not $rec)) { continue }',
      '  $sc = $ws.CreateShortcut($p)',
      '  $curArgs = [string]$sc.Arguments',
      '  if ($rec) {',
      '    $sc.Arguments = [string]$rec.originalArgs',
      '    $sc.Save()',
      '    $restored += $p',
      '  } elseif ($curArgs -match "(?:^|\\s)--remote-debugging-port=0(?:\\s|$)") {',
      '    $nextArgs = ([regex]::Replace($curArgs, "(?:^|\\s)--remote-debugging-port=0(?=\\s|$)", " ", "IgnoreCase") -replace "\\s+", " ").Trim()',
      '    $sc.Arguments = $nextArgs',
      '    $sc.Save()',
      '    $restored += $p',
      '  }',
      '}',
      '$dedPaths = @((Join-Path $desktop ($dedicated + ".lnk")), (Join-Path $programs ($dedicated + ".lnk")))',
      'foreach ($dp in $dedPaths) {',
      '  if (-not (Test-Path -LiteralPath $dp)) { continue }',
      '  $owned = $false',
      '  foreach ($cp in @($plan.createdDedicated)) {',
      '    if ($cp -and ($cp.ToLowerInvariant() -eq $dp.ToLowerInvariant())) { $owned = $true; break }',
      '  }',
      '  if (-not $owned) {',
      '    try {',
      '      $dsc = $ws.CreateShortcut($dp)',
      '      if ([string]$dsc.Description -eq "Antigravity (Kupa CN Toolkit)") { $owned = $true }',
      '    } catch {}',
      '  }',
      '  if ($owned) {',
      '    Remove-Item -LiteralPath $dp -Force',
      '    $removed += $dp',
      '  }',
      '}',
      'ConvertTo-Json -InputObject ([PSCustomObject]@{ restored = $restored; removed = $removed }) -Depth 3 -Compress',
    ].join('\n');

    const raw = runWindowsPowerShell(psScript, {
      envVars: {
        KUPA_PS_DEDICATED: DEDICATED_SHORTCUT_BASENAME,
        KUPA_PS_DESKTOP: desktopOverride,
        KUPA_PS_PROGRAMS: programsOverride,
        KUPA_PS_PLAN_B64: encodePsUtf8Base64(restorePlanJson),
      },
    });
    const parsed = raw ? JSON.parse(raw) : { restored: [], removed: [] };
    const restoredList = Array.isArray(parsed.restored) ? parsed.restored : [];
    const removedList = Array.isArray(parsed.removed) ? parsed.removed : [];
    for (const r of restoredList) delete ledger.modifiedOfficial[normalizeLedgerKey(r)];
    ledger.createdDedicated = ledger.createdDedicated.filter(
      (c) => !removedList.some((rm) => normalizeLedgerKey(rm) === normalizeLedgerKey(c))
    );
    writeShortcutLedger(ledger, options);

    const status = inspectShortcuts(options);
    return {
      ok: true,
      restored: restoredList,
      removed: removedList,
      status,
      message: '已还原由本插件修改的快捷方式配置。',
    };
  }

  if (process.platform === 'linux') {
    const desktopFile = path.join(os.homedir(), '.local', 'share', 'applications', 'antigravity-kupa-cn.desktop');
    const removed = [];
    if (fs.existsSync(desktopFile)) {
      const content = fs.readFileSync(desktopFile, 'utf8');
      const owned =
        ledger.createdDedicated.includes(desktopFile) ||
        content.includes('Kupa CN Toolkit CDP Runtime Mode');
      if (owned) {
        fs.unlinkSync(desktopFile);
        removed.push(desktopFile);
        ledger.createdDedicated = ledger.createdDedicated.filter((c) => c !== desktopFile);
        writeShortcutLedger(ledger, options);
      }
    }
    const status = inspectShortcuts(options);
    return {
      ok: true,
      restored: [],
      removed,
      status,
      message: '已移除 Antigravity (Kupa CN) 桌面启动项。',
    };
  }

  return { ok: true, restored: [], removed: [], status: before, message: '当前平台无需还原快捷方式。' };
}

function restartInCdpMode(options = {}) {
  const resolved = resolveAntigravityExecutable(options.installDir || '');
  if (!resolved.exists) {
    throw new Error(`未找到 Antigravity 可执行文件: ${resolved.exePath}`);
  }

  const delayMs = Number.isFinite(Number(options.delayMs)) && Number(options.delayMs) >= 300
    ? Math.min(15_000, Math.round(Number(options.delayMs)))
    : 1800;

  // 预检必须在任何写盘（含快捷方式修改）之前直接返回，确保零副作用
  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      exePath: resolved.exePath,
      delayMs,
      cdpFlag: CDP_FLAG,
      shortcutResult: null,
      wouldConfigureShortcuts: Boolean(options.configureShortcuts),
      message: `预检通过：将在 ${(delayMs / 1000).toFixed(1)} 秒后以 ${CDP_FLAG} 重启 ${resolved.exePath}`,
    };
  }

  let shortcutResult = null;
  if (options.configureShortcuts) {
    shortcutResult = configureShortcuts(options);
  }

  if (process.platform === 'win32') {
    const restartCfgB64 = encodePsUtf8Base64(
      JSON.stringify({
        exePath: resolved.exePath,
        workDir: resolved.installDir,
        flag: CDP_FLAG,
      })
    );
    const innerScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      `Start-Sleep -Milliseconds ${delayMs}`,
      `$cfg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${restartCfgB64}')) | ConvertFrom-Json`,
      '$exePath = [string]$cfg.exePath',
      '$workDir = [string]$cfg.workDir',
      '$flag = [string]$cfg.flag',
      '$exeNorm = [System.IO.Path]::GetFullPath($exePath).ToLowerInvariant()',
      'function Get-MatchingAppPids {',
      '  $pids = @()',
      '  try {',
      '    $wmi = Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\'" -ErrorAction SilentlyContinue',
      '    foreach ($item in @($wmi)) {',
      '      if ($item.ExecutablePath -and ([System.IO.Path]::GetFullPath($item.ExecutablePath).ToLowerInvariant() -eq $exeNorm)) {',
      '        $pids += [int]$item.ProcessId',
      '      }',
      '    }',
      '  } catch {}',
      '  return $pids',
      '}',
      '$targetPids = @(Get-MatchingAppPids)',
      'foreach ($pidItem in $targetPids) {',
      '  try {',
      '    $procObj = Get-Process -Id $pidItem -ErrorAction SilentlyContinue',
      '    if ($procObj -and $procObj.MainWindowHandle -ne 0) { [void]$procObj.CloseMainWindow() }',
      '  } catch {}',
      '}',
      '$deadline = (Get-Date).AddSeconds(10)',
      'while ((Get-Date) -lt $deadline) {',
      '  $alive = @(Get-MatchingAppPids)',
      '  if ($alive.Count -eq 0) { break }',
      '  Start-Sleep -Milliseconds 300',
      '}',
      '$stillAlive = @(Get-MatchingAppPids)',
      'if ($stillAlive.Count -gt 0) {',
      '  # 仍有窗口在等待用户保存或主动取消关闭：严禁强杀进程，安全中止本次自动重启',
      '  exit 0',
      '}',
      'Start-Sleep -Milliseconds 500',
      'Start-Process -FilePath $exePath -ArgumentList $flag -WorkingDirectory $workDir',
    ].join('\n');
    const innerEncoded = Buffer.from(innerScript, 'utf16le').toString('base64');
    const commandLine = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${innerEncoded}`;

    const launcherScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      '$si = New-CimInstance -ClassName Win32_ProcessStartup -Namespace root\\cimv2 -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
      '$cmd = [string]$env:KUPA_PS_CMDLINE',
      'if (-not $cmd) { throw "Missing KUPA_PS_CMDLINE" }',
      '$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $si }',
      'if ($res.ReturnValue -ne 0) { throw ("Win32_Process.Create failed with code " + $res.ReturnValue) }',
      'Write-Output $res.ProcessId',
    ].join('\n');

    const pid = runWindowsPowerShell(launcherScript, {
      envVars: { KUPA_PS_CMDLINE: commandLine },
    });
    return {
      ok: true,
      pid,
      exePath: resolved.exePath,
      delayMs,
      cdpFlag: CDP_FLAG,
      shortcutResult,
      message: `已调度安全重启任务（PID: ${pid}），将平滑关闭窗口后以增强模式重启；若有未保存提示则不会强杀。`,
    };
  }

  if (process.platform === 'darwin') {
    const sec = Math.max(1, Math.round(delayMs / 1000));
    const child = child_process.spawn(
      'sh',
      [
        '-c',
        'sleep "$1"; osascript -e \'tell application "Antigravity" to quit\' >/dev/null 2>&1 || true; i=0; while pgrep -x Antigravity >/dev/null 2>&1 && [ "$i" -lt 20 ]; do sleep 0.5; i=$((i+1)); done; if pgrep -x Antigravity >/dev/null 2>&1; then exit 0; fi; open -a Antigravity --args "$2"',
        '_',
        String(sec),
        CDP_FLAG,
      ],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
    return {
      ok: true,
      pid: String(child.pid || ''),
      exePath: resolved.exePath,
      delayMs,
      cdpFlag: CDP_FLAG,
      shortcutResult,
      message: `约 ${sec} 秒后将平滑重启 Antigravity。`,
    };
  }

  const sec = Math.max(1, Math.round(delayMs / 1000));
  const child = child_process.spawn(
    'sh',
    [
      '-c',
      'sleep "$1"; exe="$2"; flag="$3"; pkill -TERM -f "$exe" >/dev/null 2>&1 || true; i=0; while pgrep -f "$exe" >/dev/null 2>&1 && [ "$i" -lt 20 ]; do sleep 0.5; i=$((i+1)); done; if pgrep -f "$exe" >/dev/null 2>&1; then exit 0; fi; nohup "$exe" "$flag" >/dev/null 2>&1 &',
      '_',
      String(sec),
      resolved.exePath,
      CDP_FLAG,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();
  return {
    ok: true,
    pid: String(child.pid || ''),
    exePath: resolved.exePath,
    delayMs,
    cdpFlag: CDP_FLAG,
    shortcutResult,
    message: `约 ${sec} 秒后将以 CDP 模式重启 Antigravity。`,
  };
}

function parseLocalPathFromFileUri(rawUri) {
  if (typeof rawUri !== 'string') {
    throw new Error('无效的文件路径');
  }
  const trimmed = rawUri.trim().replace(/^(file:\/\/\/[A-Za-z])%3[aA](?=\/|$)/i, '$1:');
  if (!/^file:\/\//i.test(trimmed)) {
    throw new Error('仅支持 file:// 协议路径');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'file:') {
    throw new Error('仅支持 file:// 协议路径');
  }
  parsed.hash = '';
  parsed.search = '';
  return fileURLToPath(parsed);
}

function revealFileInExplorer(fileUri, { spawnFn = child_process.spawn } = {}) {
  const localPath = parseLocalPathFromFileUri(fileUri);
  let target = localPath;
  let exists = false;
  try {
    exists = fs.existsSync(target);
  } catch (_e) {
    exists = false;
  }
  if (!exists) {
    const parent = path.dirname(target);
    if (parent && fs.existsSync(parent)) {
      target = parent;
    } else {
      throw new Error(`目标文件不存在: ${localPath}`);
    }
  }

  let isDir = false;
  try {
    isDir = fs.statSync(target).isDirectory();
  } catch (_e) {
    isDir = false;
  }

  if (process.platform === 'win32') {
    const cleanTarget = target.replace(/"/g, '');
    const args = isDir ? [`"${cleanTarget}"`] : [`/select,"${cleanTarget}"`];
    const child = spawnFn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, path: target };
  }

  if (process.platform === 'darwin') {
    const args = isDir ? [target] : ['-R', target];
    const child = spawnFn('open', args, { detached: true, stdio: 'ignore' });
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, path: target };
  }

  const openDir = isDir ? target : path.dirname(target);
  const child = spawnFn('xdg-open', [openDir], { detached: true, stdio: 'ignore' });
  if (child && typeof child.unref === 'function') child.unref();
  return { ok: true, path: openDir };
}

module.exports = {
  CDP_FLAG,
  CDP_FLAG_TEST_RE,
  DEDICATED_SHORTCUT_BASENAME,
  stripCdpFlag,
  appendCdpFlag,
  resolveAntigravityExecutable,
  inspectShortcuts,
  inspectShortcutsAsync,
  configureShortcuts,
  restoreShortcuts,
  restartInCdpMode,
  parseLocalPathFromFileUri,
  revealFileInExplorer,
};

if (require.main === module) {
  const cmd = String(process.argv[2] || 'status').trim();
  const restArgs = process.argv.slice(3);
  const hasFlag = (f) => restArgs.includes(f);
  const getArgValue = (flag) => {
    const prefix = `${flag}=`;
    for (let i = 0; i < restArgs.length; i++) {
      const arg = String(restArgs[i] || '');
      if (arg.startsWith(prefix)) return arg.slice(prefix.length).trim();
      if (arg === flag && i + 1 < restArgs.length) {
        const next = String(restArgs[i + 1] || '').trim();
        return next.startsWith('--') ? '' : next;
      }
    }
    return '';
  };
  const installDir = getArgValue('--install-dir');
  try {
    let out;
    if (cmd === 'status') {
      out = inspectShortcuts({ installDir });
    } else if (cmd === 'configure-shortcuts') {
      out = configureShortcuts({ installDir, createDedicated: !hasFlag('--no-dedicated') });
    } else if (cmd === 'restore-shortcuts') {
      out = restoreShortcuts({ installDir });
    } else if (cmd === 'restart') {
      out = restartInCdpMode({
        installDir,
        configureShortcuts: hasFlag('--configure-shortcuts'),
        dryRun: hasFlag('--dry-run'),
      });
    } else {
      throw new Error(`未知命令: ${cmd}（支持 status | configure-shortcuts | restore-shortcuts | restart）`);
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(JSON.stringify({ ok: false, error: err?.message || String(err) }) + '\n');
    process.exit(1);
  }
}

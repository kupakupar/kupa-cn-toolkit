$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
function U([string]$b) { [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) }

$BaseUrl = if ($env:KUPA_CN_BASE_URL -and $env:KUPA_CN_BASE_URL.Trim()) { $env:KUPA_CN_BASE_URL.Trim().TrimEnd('/') } else { 'https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main' }
$TargetDir = if ($env:KUPA_CN_TARGET_DIR -and $env:KUPA_CN_TARGET_DIR.Trim()) { $env:KUPA_CN_TARGET_DIR.Trim() } else { Join-Path $env:USERPROFILE '.gemini\config\plugins\prompt-injector' }
$SkipShortcut = ($env:KUPA_CN_SKIP_SHORTCUT -eq '1' -or $env:KUPA_CN_SKIP_PATCH -eq '1')

function Find-AntigravityExe {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'),
    (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  return $null
}

function Configure-CdpShortcuts([string]$ExePath) {
  $flag = '--remote-debugging-port=0'
  $workDir = Split-Path -Parent $ExePath
  $desktop = [Environment]::GetFolderPath('Desktop')
  $programs = [Environment]::GetFolderPath('Programs')
  $ws = New-Object -ComObject WScript.Shell
  $officialPaths = @((Join-Path $desktop 'Antigravity.lnk'), (Join-Path $programs 'Antigravity.lnk'))
  foreach ($p in $officialPaths) {
    if (Test-Path -LiteralPath $p) {
      $sc = $ws.CreateShortcut($p)
      $t = [string]$sc.TargetPath
      if ($t -and ([IO.Path]::GetFullPath($t).ToLowerInvariant() -eq [IO.Path]::GetFullPath($ExePath).ToLowerInvariant())) {
        $cur = [string]$sc.Arguments
        if ($cur -notmatch '(?:^|\s)--remote-debugging-port(?:=\d+)?(?:\s|$)') {
          $sc.Arguments = if ([string]::IsNullOrWhiteSpace($cur)) { $flag } else { ($cur.Trim() + ' ' + $flag) }
          $sc.Save()
        }
      }
    }
  }
  foreach ($dir in @($desktop, $programs)) {
    if ($dir -and (Test-Path -LiteralPath $dir)) {
      $dp = Join-Path $dir 'Antigravity (Kupa CN).lnk'
      $sc = $ws.CreateShortcut($dp)
      $sc.TargetPath = $ExePath
      $sc.Arguments = $flag
      $sc.WorkingDirectory = $workDir
      $sc.IconLocation = ($ExePath + ',0')
      $sc.Description = 'Antigravity (Kupa CN Toolkit)'
      $sc.Save()
    }
  }
}

$TempRoot = Join-Path ([IO.Path]::GetTempPath()) ('kupa-cn-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null

try {
  Write-Host "[1/4] $(U '5q2j5Zyo6I635Y+WIEt1cGEgQ04gVG9vbGtpdCDmnIDmlrDlj5HluIPmuIXljZU=') ($BaseUrl)..." -ForegroundColor Cyan
  $manifestUri = "$BaseUrl/manifest.json"
  $manifest = Invoke-RestMethod -Uri $manifestUri -UseBasicParsing -TimeoutSec 25
  if (-not $manifest) {
    throw "$(U '5Y+R5biD5riF5Y2V5qC85byP5peg5pWI')"
  }
  $version = [string]$manifest.version
  $expectedSha = ([string]$manifest.sha256).Trim().ToLowerInvariant()
  $expectedSize = 0L
  if ($null -ne $manifest.size) { $expectedSize = [long]$manifest.size }
  $dlRaw = [string]$manifest.downloadUrl
  if (-not $version -or -not $expectedSha -or -not $dlRaw) {
    throw "$(U '5Y+R5biD5riF5Y2V57y65bCR54mI5pys44CB5qCh6aqM5ZKM5oiW5LiL6L295Zyw5Z2A')"
  }

  $zipUrl = if ($dlRaw -match '^https?://') { $dlRaw } else { "$BaseUrl/$($dlRaw.TrimStart('/'))" }
  $baseParsed = [Uri]$BaseUrl
  $zipParsed = [Uri]$zipUrl
  $sameOrigin = ($zipParsed.Scheme -eq $baseParsed.Scheme -and $zipParsed.Authority -eq $baseParsed.Authority)
  $officialRelease = ($zipUrl.StartsWith('https://github.com/kupakupar/kupa-cn-toolkit/', [StringComparison]::OrdinalIgnoreCase) -or $zipUrl.StartsWith('https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/', [StringComparison]::OrdinalIgnoreCase))
  if (-not ($sameOrigin -or $officialRelease)) {
    throw "$(U '5ouS57ud6Z2e5a6Y5pa55ZCM5rqQ5LiL6L296ZO+5o6l'): $zipUrl"
  }

  $zipPath = Join-Path $TempRoot "kupa-cn-toolkit-v$version.zip"
  Write-Host "[2/4] $(U '5q2j5Zyo5LiL6L29') Kupa CN Toolkit v$version..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 90
  if ($expectedSize -gt 0 -and (Get-Item -LiteralPath $zipPath).Length -ne $expectedSize) {
    throw "$(U '5a6J6KOF5YyF5paH5Lu25aSn5bCP5qCh6aqM5aSx6LSl')"
  }

  $sha256Obj = [System.Security.Cryptography.SHA256]::Create()
  try {
    $fs = [System.IO.File]::OpenRead($zipPath)
    try {
      $actualSha = ([BitConverter]::ToString($sha256Obj.ComputeHash($fs))).Replace('-', '').ToLowerInvariant()
    } finally {
      $fs.Dispose()
    }
  } finally {
    $sha256Obj.Dispose()
  }
  if ($actualSha -ne $expectedSha) {
    throw "$(U '5a6J6KOF5YyFIFNIQS0yNTYg5qCh6aqM5aSx6LSl') ($(U '5pyf5pyb'): $expectedSha, $(U '5a6e6ZmF'): $actualSha)"
  }

  Write-Host "[3/4] $(U '5q2j5Zyo5a6J5YWo5qCh6aqM5bm26Kej5Y6L5a6J6KOF5Yiw') $TargetDir..." -ForegroundColor Cyan
  $extractDir = Join-Path $TempRoot 'extracted'
  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
  $extractFull = [IO.Path]::GetFullPath($extractDir).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    foreach ($entry in $archive.Entries) {
      $rel = ($entry.FullName -replace '\\', '/').TrimStart('/')
      if ([string]::IsNullOrWhiteSpace($rel) -or $rel.EndsWith('/')) { continue }
      if ($rel -match '(^|/)\.\.(/|$)' -or $rel -match '^[A-Za-z]:') {
        throw "$(U '5a6J6KOF5YyF5YyF5ZCr6Z2e5rOV6Lev5b6E5p2h55uu'): $rel"
      }
      $lower = $rel.ToLowerInvariant()
      if ($rel -eq 'rules/AGENTS.md' -or $rel -eq 'agents/kupadesk.md' -or $lower.StartsWith('scripts/') -or $lower.StartsWith('.git/') -or $lower.StartsWith('node_modules/') -or $lower.EndsWith('.pem') -or $lower.EndsWith('.key')) {
        throw "$(U '5a6J6KOF5YyF5YyF5ZCr56aB5q2i5p2h55uu'): $rel"
      }
      $destFile = [IO.Path]::GetFullPath((Join-Path $extractDir ($rel -replace '/', '\')))
      if (-not $destFile.StartsWith($extractFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "$(U '5Y6L57yp5YyF5paH5Lu26Lev5b6E6LaK55WM'): $rel"
      }
      $destParent = [IO.Path]::GetDirectoryName($destFile)
      if (-not (Test-Path -LiteralPath $destParent)) {
        New-Item -ItemType Directory -Path $destParent -Force | Out-Null
      }
      $inStream = $entry.Open()
      try {
        $outStream = [IO.File]::Create($destFile)
        try {
          $inStream.CopyTo($outStream)
        } finally {
          $outStream.Dispose()
        }
      } finally {
        $inStream.Dispose()
      }
    }
  } finally {
    $archive.Dispose()
  }

  if (-not (Test-Path -LiteralPath (Join-Path $extractDir 'plugin.json'))) {
    throw "$(U '6Kej5Y6L5ZCO57y65bCRIHBsdWdpbi5qc29u')"
  }

  $backupDir = Join-Path $TempRoot 'backup-old'
  if (Test-Path -LiteralPath $TargetDir) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue | Move-Item -Destination $backupDir -Force
  } else {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
  }

  try {
    Get-ChildItem -LiteralPath $extractDir -Force | Copy-Item -Destination $TargetDir -Recurse -Force
  } catch {
    if (Test-Path -LiteralPath $backupDir) {
      Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
      Get-ChildItem -LiteralPath $backupDir -Force -ErrorAction SilentlyContinue | Move-Item -Destination $TargetDir -Force
    }
    throw
  }

  Write-Host "Kupa CN Toolkit v$version $(U '5o+S5Lu25paH5Lu25bey5a6J6KOF6Iez'): $TargetDir" -ForegroundColor Green

  if (-not $SkipShortcut) {
    $agyExe = Find-AntigravityExe
    if ($agyExe) {
      Write-Host "[4/4] $(U '5q2j5Zyo6YWN572u5YWN5pS55Y6f5YyF5ZCv5Yqo5b+r5o235pa55byP77yI5LiN5L+u5pS5IGFwcC5hc2Fy77yJLi4u')" -ForegroundColor Cyan
      $launcherScript = Join-Path $TargetDir 'lib\cdp-launcher.cjs'
      $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
        Where-Object { $_.Source -and $_.Source -match '\.(exe|cmd)$' -and $_.Source -notmatch 'antigravity' } |
        Select-Object -First 1
      $configuredViaNode = $false
      if ($nodeCmd -and (Test-Path -LiteralPath $launcherScript)) {
        $prevEap = $ErrorActionPreference
        try {
          $ErrorActionPreference = 'Continue'
          $global:LASTEXITCODE = 1
          $null = & $nodeCmd.Source $launcherScript configure-shortcuts --install-dir (Split-Path -Parent $agyExe) 2>&1
          if ($LASTEXITCODE -eq 0) { $configuredViaNode = $true }
        } catch {
          $configuredViaNode = $false
        } finally {
          $ErrorActionPreference = $prevEap
        }
      }
      if (-not $configuredViaNode) {
        Configure-CdpShortcuts -ExePath $agyExe
      }
      Write-Host "$(U '5bey5pu05paw5qGM6Z2i5LiO5byA5aeL6I+c5Y2V5b+r5o235pa55byP77yM5bm25Yib5bu66Ziy5pu05paw6KaG55uW55qE44CMQW50aWdyYXZpdHkgKEt1cGEgQ04p44CN44CC')" -ForegroundColor Green
    } else {
      Write-Host "[4/4] $(U '5pyq5om+5Yiw6buY6K6k5L2N572u55qEIEFudGlncmF2aXR5LmV4Ze+8jOivt+WcqOaJk+W8gOWuouaIt+err+WQjui+k+WFpSAvY24g5LiA6ZSu5ZCv55So44CC')" -ForegroundColor Yellow
    }
  } else {
    Write-Host "[4/4] $(U '5bey6Lez6L+H5b+r5o235pa55byP6YWN572u') (KUPA_CN_SKIP_SHORTCUT=1)." -ForegroundColor DarkGray
  }

  Write-Host "$(U '5a6J6KOF5a6M5oiQ77yB6YeN5ZCv5oiW5Y+M5Ye75b+r5o235pa55byP5ZCv5YqoIEFudGlncmF2aXR5IOWNs+WPr+iHquWKqOeUn+aViO+8jOS5n+WPr+i+k+WFpSAvY24g5omT5byA5a6Y5pa55L6n6L656Z2i5p2/44CC')" -ForegroundColor Green
} finally {
  if (Test-Path -LiteralPath $TempRoot) {
    Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

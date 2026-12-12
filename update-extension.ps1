# YT-VJ BPM Sync extension updater (GitHub edition).
# Downloads the latest extension zip from the release repo, extracts it
# over the fixed extension folder, then serves the new version on
# http://127.0.0.1:18765/version for 90 seconds. The open console polls
# that endpoint and reloads the extension by itself.
# Falls back to the newest zip in Downloads when GitHub is unreachable.
# Updates itself first (the copy on GitHub wins), and installs the
# LipSync bridge only when its build changed.
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 misreads
# UTF-8 files without a BOM as Shift-JIS and breaks on Japanese text.
$ErrorActionPreference = "Stop"

# Self-update: run the newest updater from the release repo, so changes
# to this file reach everyone without copying it by hand. The fresh copy
# replaces this file and runs once (the flag stops a second round).
if (-not $env:YTVJ_UPDATER_FRESH) {
    try {
        $selfUrl = "https://raw.githubusercontent.com/KantaKoba/yt-vj-extension/main/update-extension.ps1"
        $selfNew = Join-Path $env:TEMP "yt-vj-update-extension.ps1"
        Invoke-WebRequest -Uri $selfUrl -OutFile $selfNew -UseBasicParsing
        $txt = Get-Content $selfNew -Raw
        if ($txt -match "YT-VJ BPM Sync extension updater" -and
            (Get-FileHash $selfNew).Hash -ne (Get-FileHash $PSCommandPath).Hash) {
            Copy-Item $selfNew $PSCommandPath -Force
            Write-Host "The updater itself was updated. Running the new one..."
            $env:YTVJ_UPDATER_FRESH = "1"
            & powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath
            exit $LASTEXITCODE
        }
    } catch {
        Write-Host "Updater self-check skipped: $($_.Exception.Message)"
    }
}
$dest = Join-Path $env:USERPROFILE "yt-vj-extension"
$zipUrl = "https://raw.githubusercontent.com/KantaKoba/yt-vj-extension/main/yt-vj-bpm-sync-extension.zip"
$tmpZip = Join-Path $env:TEMP "yt-vj-bpm-sync-extension.zip"

$zipPath = $null
try {
    Write-Host "Downloading latest zip from GitHub..."
    Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -UseBasicParsing
    $zipPath = $tmpZip
    Write-Host "Downloaded."
} catch {
    Write-Host "GitHub download failed; falling back to Downloads folder."
    $downloads = Join-Path $env:USERPROFILE "Downloads"
    $zip = Get-ChildItem -Path $downloads -Filter "yt-vj-bpm-sync-extension*.zip" |
           Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $zip) {
        Write-Host "No zip found in Downloads either."
        Read-Host "Press Enter to exit"
        exit 1
    }
    $zipPath = $zip.FullName
    Write-Host "Using zip: $($zip.Name)"
}

# Fonts placed by hand (licensed fonts that are not in the zip, e.g. the
# Y1 fonts) live in extension\fonts. Keep them across the wipe below:
# back the folder up, extract, then restore only files the zip lacks.
$fontDir = Join-Path $dest "extension\fonts"
$fontKeep = Join-Path $env:TEMP "yt-vj-fonts-keep"
if (Test-Path $fontKeep) { Remove-Item $fontKeep -Recurse -Force }
if (Test-Path $fontDir) { Copy-Item $fontDir $fontKeep -Recurse -Force }

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Path $dest | Out-Null
Expand-Archive -Path $zipPath -DestinationPath $dest -Force

if (Test-Path $fontKeep) {
    if (-not (Test-Path $fontDir)) { New-Item -ItemType Directory -Path $fontDir | Out-Null }
    $kept = 0
    Get-ChildItem -Path $fontKeep -File | ForEach-Object {
        $target = Join-Path $fontDir $_.Name
        if (-not (Test-Path $target)) { Copy-Item $_.FullName $target; $kept++ }
    }
    Remove-Item $fontKeep -Recurse -Force
    if ($kept -gt 0) { Write-Host "Kept $kept hand-placed font file(s) in extension\fonts." }
}

$manifest = Get-Content (Join-Path $dest "extension\manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $manifest.version
Write-Host "Extracted: v$version -> $dest\extension"

# LipSync bridge (optional): install or update the Windows build in its
# own folder (not wiped with the extension). The download (about 60MB)
# happens only when the release holds a different build than the one
# installed (compared by the SHA-256 published next to the zip). Then:
#   1. register auto-start for the extension folder (Native Messaging),
#      so the console starts the bridge by itself from now on;
#   2. start it once in the background (it leaves after a minute alone).
# Any failure here leaves the extension update untouched.
$bridgeDir = Join-Path $env:USERPROFILE "yt-vj-lipsync"
$bridgeExe = Join-Path $bridgeDir "ytvj-lipsync.exe"
$bridgeStamp = Join-Path $bridgeDir "build.sha256"
$bridgeBase = "https://github.com/KantaKoba/yt-vj-extension/releases/download/lipsync-bridge-latest"
try {
    $want = $null
    try {
        $shaFile = Join-Path $env:TEMP "ytvj-lipsync-win.sha256"
        Invoke-WebRequest -Uri "$bridgeBase/ytvj-lipsync-win.sha256" -OutFile $shaFile -UseBasicParsing
        $want = (Get-Content $shaFile -Raw).Trim().ToLower()
    } catch { $want = $null }
    $have = $null
    if ((Test-Path $bridgeExe) -and (Test-Path $bridgeStamp)) { $have = (Get-Content $bridgeStamp -Raw).Trim().ToLower() }
    if ($want -and $have -eq $want) {
        Write-Host "LipSync bridge is up to date (no download)."
    } else {
        Write-Host "Downloading the LipSync bridge (about 60MB)..."
        $bridgeZip = Join-Path $env:TEMP "ytvj-lipsync-win.zip"
        Invoke-WebRequest -Uri "$bridgeBase/ytvj-lipsync-win.zip" -OutFile $bridgeZip -UseBasicParsing
        $got = (Get-FileHash $bridgeZip -Algorithm SHA256).Hash.ToLower()
        if ($want -and $got -ne $want) { throw "download incomplete (checksum mismatch); run update.bat again later" }
        # Extract next to the old one first; swap only when that worked.
        $bridgeNew = "$bridgeDir.new"
        if (Test-Path $bridgeNew) { Remove-Item $bridgeNew -Recurse -Force }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($bridgeZip, $bridgeNew)
        Set-Content -Path (Join-Path $bridgeNew "build.sha256") -Value $got -NoNewline -Encoding ascii
        Get-Process -Name "ytvj-lipsync" -ErrorAction SilentlyContinue | Stop-Process -Force
        Start-Sleep -Milliseconds 800
        # Rename the old one aside (fails whole if a file is still in use,
        # leaving it intact), put the new one in place, then clean up.
        $bridgeOld = "$bridgeDir.old"
        if (Test-Path $bridgeOld) { Remove-Item $bridgeOld -Recurse -Force -ErrorAction SilentlyContinue }
        if (Test-Path $bridgeDir) { Rename-Item $bridgeDir (Split-Path $bridgeOld -Leaf) }
        Move-Item $bridgeNew $bridgeDir
        if (Test-Path $bridgeOld) { Remove-Item $bridgeOld -Recurse -Force -ErrorAction SilentlyContinue }
        Remove-Item $bridgeZip -Force -ErrorAction SilentlyContinue
        Write-Host "LipSync bridge installed: $bridgeDir"
    }
    & $bridgeExe --register (Join-Path $dest "extension")
    if ($LASTEXITCODE -ne 0) { Write-Host "Auto-start could not be registered (see the line above)." }
    if (-not (Get-Process -Name "ytvj-lipsync" -ErrorAction SilentlyContinue)) {
        Start-Process -FilePath $bridgeExe -ArgumentList "--exit-when-idle" -WindowStyle Hidden
    }
    Write-Host "LipSync bridge ready."
} catch {
    Write-Host "LipSync bridge not updated (optional): $($_.Exception.Message)"
}
Write-Host "If the console is open, it reloads itself within a few seconds."
Write-Host "If not, launch it from the extension icon."

# Serve the new version on 127.0.0.1:18765 for 120 seconds so the open
# console notices and reloads itself. A raw TcpListener is used instead
# of HttpListener: it needs no URL reservation and cannot hit prefix
# conflicts with a previous run's registration. Another program may hold
# 18765 for good: then 28766 is used (consoles from this update on look there).
$tcp = $null
$started = $false
$port = 0
for ($i = 0; $i -lt 15 -and -not $started; $i++) {
    foreach ($p in 18765, 28766) {
        try {
            $tcp = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
            $tcp.Start()
            $started = $true
            $port = $p
            break
        } catch { $tcp = $null }
    }
    if (-not $started) { Start-Sleep -Seconds 2 }
}
if ($port -ne 18765) {
    Write-Host "Port 18765 is busy (another update window may be open, or another program uses it)."
    # Name who holds it, so a report can tell what is in the way.
    try {
        Get-NetTCPConnection -LocalPort 18765 -State Listen -ErrorAction Stop | ForEach-Object {
            $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
            $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" -ErrorAction SilentlyContinue).CommandLine
            Write-Host "  in use by: $($p.ProcessName) (PID $($_.OwningProcess)) $cmd"
        }
    } catch { Write-Host "  (could not tell which program holds it: netstat -ano | findstr 18765)" }
}
if (-not $started) {
    Write-Host "Ports 18765 and 28766 are both busy."
    Write-Host "Close other update windows, or use the reload button in the console header."
    Read-Host "Press Enter to exit"
    exit 1
}
if ($port -ne 18765) {
    Write-Host "Using port $port instead. A console from before this update does not look there:"
    Write-Host "if it does not reload by itself, use the reload button in the console header."
}
Write-Host "Serving version v$version on port $port for 120 seconds..."
$body = [System.Text.Encoding]::UTF8.GetBytes($version)
$head = "HTTP/1.1 200 OK`r`nContent-Type: text/plain`r`nAccess-Control-Allow-Origin: *`r`nContent-Length: $($body.Length)`r`nConnection: close`r`n`r`n"
$headBytes = [System.Text.Encoding]::ASCII.GetBytes($head)
$deadline = (Get-Date).AddSeconds(120)
try {
    while ((Get-Date) -lt $deadline) {
        if (-not $tcp.Pending()) { Start-Sleep -Milliseconds 200; continue }
        $client = $tcp.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 2000
            $buf = New-Object byte[] 4096
            try { [void]$stream.Read($buf, 0, $buf.Length) } catch {}
            $stream.Write($headBytes, 0, $headBytes.Length)
            $stream.Write($body, 0, $body.Length)
            $stream.Flush()
        } catch {} finally { $client.Close() }
    }
} finally {
    $tcp.Stop()
}
Write-Host "Done."

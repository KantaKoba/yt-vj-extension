# YT-VJ BPM Sync extension updater (GitHub edition).
# Downloads the latest extension zip from the release repo, extracts it
# over the fixed extension folder, then serves the new version on
# http://127.0.0.1:18765/version for 90 seconds. The open console polls
# that endpoint and reloads the extension by itself.
# Falls back to the newest zip in Downloads when GitHub is unreachable.
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 misreads
# UTF-8 files without a BOM as Shift-JIS and breaks on Japanese text.
$ErrorActionPreference = "Stop"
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
# own folder (not wiped with the extension), then start it once in the
# background. The console, reloading in a moment, connects to it and the
# bridge registers itself with Chrome, so from then on opening the
# console starts it automatically (Native Messaging). Any failure here
# leaves the extension update untouched.
$bridgeDir = Join-Path $env:USERPROFILE "yt-vj-lipsync"
$bridgeUrl = "https://github.com/KantaKoba/yt-vj-extension/releases/download/lipsync-bridge-latest/ytvj-lipsync-win.zip"
try {
    Write-Host "Updating the LipSync bridge..."
    $bridgeZip = Join-Path $env:TEMP "ytvj-lipsync-win.zip"
    Invoke-WebRequest -Uri $bridgeUrl -OutFile $bridgeZip -UseBasicParsing
    Get-Process -Name "ytvj-lipsync" -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 800
    if (Test-Path $bridgeDir) { Remove-Item $bridgeDir -Recurse -Force }
    Expand-Archive -Path $bridgeZip -DestinationPath $bridgeDir -Force
    $bridgeExe = Join-Path $bridgeDir "ytvj-lipsync.exe"
    Start-Process -FilePath $bridgeExe -ArgumentList "--exit-when-idle" -WindowStyle Hidden
    Write-Host "LipSync bridge ready: $bridgeDir"
} catch {
    Write-Host "LipSync bridge not updated (optional): $($_.Exception.Message)"
}
Write-Host "If the console is open, it reloads itself within a few seconds."
Write-Host "If not, launch it from the extension icon."

# Serve the new version on 127.0.0.1:18765 for 120 seconds so the open
# console notices and reloads itself. A raw TcpListener is used instead
# of HttpListener: it needs no URL reservation and cannot hit prefix
# conflicts with a previous run's registration.
$tcp = $null
$started = $false
for ($i = 0; $i -lt 30; $i++) {
    try {
        $tcp = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 18765)
        $tcp.Start()
        $started = $true
        break
    } catch { Start-Sleep -Seconds 2 }
}
if (-not $started) {
    Write-Host "Port 18765 is busy (another update window may be open)."
    Write-Host "Close the other update window, or use the reload button in the console header."
    Read-Host "Press Enter to exit"
    exit 1
}
Write-Host "Serving version v$version on port 18765 for 120 seconds..."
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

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

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Path $dest | Out-Null
Expand-Archive -Path $zipPath -DestinationPath $dest -Force

$manifest = Get-Content (Join-Path $dest "extension\manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $manifest.version
Write-Host "Extracted: v$version -> $dest\extension"
Write-Host "If the console is open, it reloads itself within a few seconds."
Write-Host "If not, launch it from the extension icon."

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://127.0.0.1:18765/")
# A previous run may still hold the port for a few seconds; retry.
$started = $false
for ($i = 0; $i -lt 15; $i++) {
    try { $listener.Start(); $started = $true; break }
    catch { Start-Sleep -Seconds 2 }
}
if (-not $started) {
    Write-Host "Port 18765 is busy (another update window may be open)."
    Write-Host "Close the other update window, or use the reload button in the console header."
    Read-Host "Press Enter to exit"
    exit 1
}
$deadline = (Get-Date).AddSeconds(90)
try {
    while ((Get-Date) -lt $deadline) {
        $ctx = $listener.GetContext()
        $body = [System.Text.Encoding]::UTF8.GetBytes($version)
        $ctx.Response.ContentType = "text/plain"
        $ctx.Response.Headers.Add("Access-Control-Allow-Origin", "*")
        $ctx.Response.OutputStream.Write($body, 0, $body.Length)
        $ctx.Response.Close()
    }
} finally {
    $listener.Stop()
}
Write-Host "Done."

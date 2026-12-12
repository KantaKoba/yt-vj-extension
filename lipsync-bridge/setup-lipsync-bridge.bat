@echo off
rem LipSync bridge setup (run once). Installs the Python packages.
cd /d "%~dp0"
python -m pip install --upgrade -r requirements.txt
echo.
echo yt-dlp also needs a JavaScript runtime for YouTube: install Deno once with
echo   winget install DenoLand.Deno
pause

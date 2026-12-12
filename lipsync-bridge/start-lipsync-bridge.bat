@echo off
rem LipSync bridge: keep this window open while you VJ.
cd /d "%~dp0"
python -B bridge.py %*
pause

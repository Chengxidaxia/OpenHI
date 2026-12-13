@echo off
rem Pack OpenHuman into dist\OpenHI.7z (whitelist based, see tools\pack.ps1)
chcp 65001 >nul
cd /d "%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\pack.ps1" %*

echo.
pause

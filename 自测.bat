@echo off
chcp 936 >nul
title OpenHuman 自测
cd /d "%~dp0"

for /f "delims=" %%i in ('node -e "process.stdout.write(require('./data/config.json').panel.token)" 2^>nul') do set "OH_TOKEN=%%i"

if "%OH_TOKEN%"=="" (
  echo   [错误] 读不到令牌，请先启动一次服务。
  pause
  exit /b 1
)

node scripts\smoke.js "%OH_TOKEN%"
echo.
pause

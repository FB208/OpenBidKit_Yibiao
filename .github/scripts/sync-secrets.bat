@echo off
setlocal
chcp 65001 >nul
title 同步 GitHub Secrets (.env.secrets)

REM 切换到项目根目录，确保 gh secret 命令定位到当前 Git 仓库
cd /d "%~dp0..\.."

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0sync-secrets.ps1"
set "EXIT_CODE=%ERRORLEVEL%"

echo.
pause
exit /b %EXIT_CODE%

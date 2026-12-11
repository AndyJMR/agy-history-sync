@echo off
chcp 65001 >nul
title Antigravity 历史会话迁移与合并工具

where node >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 22.5 或更高版本。
    pause
    exit /b 1
)

node "%~dp0agy-sync.mjs" %*
echo.
pause

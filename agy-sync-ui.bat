@echo off
chcp 65001 >nul
title Antigravity 历史会话与记忆同步工具 (Web UI)

where node >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 22.5 或更高版本。
    pause
    exit /b 1
)

node "%~dp0agy-sync-ui.mjs" %*
if errorlevel 1 (
    echo.
    pause
)

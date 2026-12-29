@echo off
rem ============================================================
rem  LAN file share launcher. All text kept ASCII on purpose:
rem  non-ASCII bytes in a UTF-8 .bat are misparsed by cmd's GBK
rem  decoder and break commands like "if errorlevel".
rem ============================================================
title LAN File Share
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js was not found.
  echo Please install the LTS build from https://nodejs.org first.
  echo.
  pause
  exit /b 1
)

chcp 65001 >nul
echo Starting LAN file share, the browser will open automatically...
echo Keep this window open while sharing. Close it to stop the server.
echo.

node server.js --open

echo.
echo Server stopped.
pause

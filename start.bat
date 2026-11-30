@echo off
rem nexus trial launcher (T-0057). Double-click: start. With arguments: --reset-password (new admin
rem password, service must be stopped) or --dry-run (show the mode and the environment only).
rem ASCII only on purpose: cmd reads this file in code page 936 on a Chinese Windows, so every Chinese
rem sentence is printed by tools\trial.ts, never from here. No absolute paths: everything is relative to this folder.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this computer.
  echo Install Node.js 24 or newer from https://nodejs.org/ and then double-click again.
  echo.
  pause
  exit /b 1
)
node -e "if(Number(process.versions.node.split('.')[0])<24){console.error('Node.js 24 or newer is required. Found '+process.versions.node+'.');process.exit(1)}" >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or newer is required. Install it from https://nodejs.org/ and then double-click again.
  echo.
  pause
  exit /b 1
)
node tools\trial.ts %*
set "CODE=%errorlevel%"
if "%CODE%"=="0" if "%~1"=="" exit /b 0
echo.
pause
exit /b %CODE%

@echo off
rem nexus trial stopper (T-0057): stops only what start.bat started (the two ports it recorded, each
rem process verified first), then prints that the ports are free. Nothing else on this computer is touched.
rem ASCII only on purpose: cmd reads this file in code page 936 on a Chinese Windows, so every Chinese
rem sentence is printed by tools\trial.ts, never from here. No absolute paths: everything is relative to this folder.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this computer.
  echo If a launcher window is still open, close it: closing the window stops the service.
  echo.
  pause
  exit /b 1
)
node tools\trial.ts --stop
set "CODE=%errorlevel%"
echo.
pause
exit /b %CODE%

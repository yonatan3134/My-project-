@echo off
title Mountain Race - keep this window open
cd /d "%~dp0"
set "NODE_EXE=%~dp0node\node.exe"
if exist "%NODE_EXE%" goto run
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js is missing. Please extract the whole zip file again.
  echo.
  pause
  exit /b 1
)
set "NODE_EXE=node"
:run
set OPEN_BROWSER=1
"%NODE_EXE%" "%~dp0app\server.js"
echo.
echo   The program stopped. Press any key to close.
pause >nul

@echo off
setlocal
title NTR Automation
cd /d "%~dp0"

REM Port the app listens on (override by setting PORT before running).
if "%PORT%"=="" set PORT=4477

echo ==============================================
echo   NTR Automation
echo ==============================================

REM Check Node is available.
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found on PATH. Install it from https://nodejs.org
  pause
  exit /b 1
)

REM Install dependencies on first run.
if not exist "node_modules" (
  echo Installing dependencies ^(first run^)...
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

echo.
echo Starting server on http://localhost:%PORT%
echo Opening browser...
start "" "http://127.0.0.1:4100/ntr-boot.html?port=%PORT%&path=%CD%"

echo Press Ctrl+C to stop.
echo.
node server/index.js

pause

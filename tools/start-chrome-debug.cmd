@echo off
REM Starts Chrome with remote debugging on, so web flows can attach and open a
REM tab in this same browser session (Settings -> Flows -> "Attach to Chrome").
REM Chrome 136+ refuses --remote-debugging-port on the normal profile folder, so
REM this uses a dedicated copy at %LOCALAPPDATA%\Google\Chrome\DebugProfile.
REM First run only: in the window that opens, install the 1Password extension
REM from the Chrome Web Store and sign in to it (a fresh profile has no
REM extensions, so the passkey prompt would otherwise offer nothing). It all
REM persists in that folder from then on.
set "DBG_DIR=%LOCALAPPDATA%\Google\Chrome\DebugProfile"
start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="%DBG_DIR%" %*

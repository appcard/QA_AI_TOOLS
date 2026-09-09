#!/bin/bash
# Double-clickable launcher for macOS. Lives next to server/ and package.json.
# Opens a Terminal window, starts the server, and points the browser at it.
set -uo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-4477}"

hr() { printf '=%.0s' {1..46}; echo; }
pause_exit() { echo; read -r -p "Press Return to close this window."; exit "${1:-1}"; }

hr
echo "  NTR Automation"
hr

# A DMG (or any /Volumes mount) is read-only, and this app writes flows, runs,
# screenshots and config snapshots next to itself. Fail early with the fix.
case "$PWD" in
  /Volumes/*)
    echo "[STOP] You are running this straight from the disk image, which is read-only."
    echo
    echo "  Drag the \"NTR Automation\" folder to Applications (or your Desktop),"
    echo "  then run it from there."
    pause_exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js was not found on your PATH."
  echo "        Install it with:  brew install node"
  echo "        ...or download it from https://nodejs.org (18 or newer)."
  pause_exit 1
fi
echo "Node:  $(node --version)"

# adb is only needed to drive a physical terminal. Web flows (target:"web") work
# without it, so this is a warning rather than a hard stop.
if command -v adb >/dev/null 2>&1; then
  echo "adb:   $(adb version 2>/dev/null | head -n 1)"
else
  echo "adb:   NOT FOUND — device features will be unavailable."
  echo "       Install with:  brew install --cask android-platform-tools"
fi

if [ ! -d node_modules ]; then
  echo
  echo "Installing dependencies (first run only)..."
  if ! npm install --no-fund --no-audit; then
    echo "[ERROR] npm install failed. Check your network connection and try again."
    pause_exit 1
  fi
fi

echo
echo "Starting on http://localhost:$PORT"
echo "Press Ctrl+C to stop."
echo

# Open the UI once the port is actually accepting connections, so the browser
# doesn't land on a connection error on a slow first start.
(
  for _ in $(seq 1 40); do
    if nc -z localhost "$PORT" >/dev/null 2>&1; then
      open "http://localhost:$PORT"
      exit 0
    fi
    sleep 0.5
  done
) &

PORT="$PORT" node server/index.js
status=$?
echo
echo "Server stopped (exit $status)."
pause_exit "$status"

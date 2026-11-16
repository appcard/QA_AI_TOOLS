#!/bin/bash
# macOS counterpart of start.bat. Double-click it in Finder, or from Terminal:
#     ./start.command
# Override the port with:  PORT=5000 ./start.command
cd "$(dirname "$0")" || exit 1

# Port the app listens on (override by setting PORT before running).
PORT="${PORT:-4477}"
export PORT

pause_exit() { echo; read -r -p "Press Return to close this window."; exit "${1:-1}"; }

echo "=============================================="
echo "  NTR Automation"
echo "=============================================="

# Check Node is available.
if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js was not found on PATH. Install it with 'brew install node' or from https://nodejs.org"
  pause_exit 1
fi

# Install dependencies on first run.
if [ ! -d node_modules ]; then
  echo "Installing dependencies (first run)..."
  if ! npm install --no-fund --no-audit; then
    echo "[ERROR] npm install failed."
    pause_exit 1
  fi
fi

echo
echo "Starting server on http://localhost:$PORT"
echo "Press Ctrl+C to stop."
echo

# Open the browser once the port is actually listening, so a slow start
# doesn't land on a connection error.
(
  for _ in $(seq 1 40); do
    if nc -z localhost "$PORT" >/dev/null 2>&1; then
      open "http://localhost:$PORT"
      exit 0
    fi
    sleep 0.5
  done
) &

node server/index.js
pause_exit $?

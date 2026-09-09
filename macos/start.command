#!/bin/bash
# Start NTR Automation. Assumes it is already installed (dependencies present).
# Double-click it, or from Terminal:  bash start.command
#
# Override the port with:  PORT=5000 bash start.command
cd "$(dirname "$0")" || exit 1

PORT="${PORT:-4477}"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found. Install it with 'brew install node' or from https://nodejs.org"
  read -r -p "Press Return to close."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "[ERROR] Dependencies are not installed yet."
  echo "        Run install.command once, or:  npm install --omit=dev"
  read -r -p "Press Return to close."
  exit 1
fi

echo "NTR Automation — http://localhost:$PORT   (Ctrl+C to stop)"

# Open the browser only once the port is actually listening, so a slow start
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

PORT="$PORT" exec node server/index.js

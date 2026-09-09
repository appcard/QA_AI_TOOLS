// Build a single self-extracting macOS installer: shell logic up front, the whole
// application as a base64 zip appended after a marker line. One file to copy to a
// Mac — no separate archive, no folder structure to preserve.
//
//   node macos/make-self-installer.mjs            (from the project root)
//
// Re-run it after changing anything under server/ or public/: the payload is a
// snapshot, not a live reference.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OUT = "install-ntr-macos.command";
const MARKER = "__PAYLOAD_BELOW__";
const INCLUDE = ["flows", "macos", "public", "screen-shots", "server", "package.json", "package-lock.json", "README.md"];

// Windows ships bsdtar, which writes zip entries with forward slashes. PowerShell's
// Compress-Archive writes backslashes, which macOS extracts as literal filenames.
const zipPath = join(tmpdir(), `ntr-payload-${Date.now()}.zip`);
execFileSync("tar", [
  "-a", "-c", "-f", zipPath,
  "--exclude=node_modules", "--exclude=runs", "--exclude=.git", "--exclude=.claude",
  "--exclude=*.zip", "--exclude=server-run.*", "--exclude=config-snapshots.json",
  "--exclude=start.bat", "--exclude=.DS_Store",
  ...INCLUDE.filter((p) => existsSync(p)),
], { stdio: "inherit" });

const payload = readFileSync(zipPath).toString("base64").replace(/(.{76})/g, "$1\n");
rmSync(zipPath, { force: true });

const script = `#!/bin/bash
# NTR Automation — self-contained macOS installer.
#
# Everything the app needs is embedded in this one file. Copy it to the Mac and:
#
#     bash install-ntr-macos.command
#
# It unpacks into a "NTR Automation" folder next to this file, installs the Node
# dependencies, and leaves a double-clickable launcher behind. Re-running it
# updates the program files and never touches your flows, screens, run history or
# config snapshots.
#
# Flags:  --yes          accept every prompt (unattended)
#         --dir <path>   unpack somewhere else
set -uo pipefail

APP_NAME="NTR Automation"
SELF="$0"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEST="\${INSTALL_DIR:-$SCRIPT_DIR/$APP_NAME}"
ASSUME_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1; shift ;;
    --dir) DEST="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 2 ;;
  esac
done

hr() { printf '=%.0s' {1..52}; echo; }
step() { echo; echo "==> $*"; }
warn() { echo "    ! $*"; }
die() { echo; echo "[ERROR] $*"; echo; read -r -p "Press Return to close."; exit 1; }

ask() {
  local prompt="$1" default="\${2:-yes}" reply
  if [ "$ASSUME_YES" -eq 1 ]; then return 0; fi
  if [ "$default" = "no" ]; then
    read -r -p "    $prompt [y/N] " reply
    [[ "$reply" =~ ^[Yy] ]]
  else
    read -r -p "    $prompt [Y/n] " reply
    [[ ! "$reply" =~ ^[Nn] ]]
  fi
}

# macOS has shipped both GNU-style (-d) and BSD-style (-D) base64 over the years,
# so feature-test rather than guess; openssl is the last resort.
decode_b64() {
  if echo "eA==" | base64 -d >/dev/null 2>&1; then base64 -d
  elif echo "eA==" | base64 -D >/dev/null 2>&1; then base64 -D
  else openssl base64 -d
  fi
}

hr
echo "  $APP_NAME — installer"
hr
echo "  Into: $DEST"

[ "$(uname -s)" = "Darwin" ] || die "This installer is for macOS. Detected: $(uname -s)"

# ---------------------------------------------------------------- prerequisites
step "Checking prerequisites"

if command -v node >/dev/null 2>&1; then
  echo "    node $(node --version)"
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$NODE_MAJOR" -ge 18 ] 2>/dev/null || warn "Node 18+ is recommended (found $(node --version))."
else
  warn "Node.js is not installed — the app cannot run without it."
  if command -v brew >/dev/null 2>&1; then
    if ask "Install Node.js with Homebrew now?"; then
      brew install node || die "brew install node failed."
    else
      die "Install Node.js from https://nodejs.org and run this installer again."
    fi
  else
    die "Install Node.js from https://nodejs.org (or install Homebrew first), then re-run this installer."
  fi
fi

if command -v adb >/dev/null 2>&1; then
  echo "    $(adb version 2>/dev/null | head -n 1)"
else
  warn "adb not found — needed to drive a physical NTR terminal (web flows work without it)."
  if command -v brew >/dev/null 2>&1; then
    if ask "Install Android platform-tools with Homebrew now?"; then
      brew install --cask android-platform-tools || warn "Install failed; you can do it later."
    fi
  else
    warn "Install later with: brew install --cask android-platform-tools"
  fi
fi

# -------------------------------------------------------------------- unpacking
step "Unpacking the application"

TMP="$(mktemp -d)" || die "Could not create a temporary folder."
trap 'rm -rf "$TMP"' EXIT

LINE="$(awk '/^${MARKER}$/{ print NR + 1; exit 0 }' "$SELF")"
[ -n "$LINE" ] || die "This file is damaged: the embedded payload marker is missing."
# Strip CR: some transfer paths (email, chat, Windows editors) rewrite the file with
# CRLF endings, and a stray CR makes base64 reject the stream.
tail -n "+$LINE" "$SELF" | tr -d '\\r' | decode_b64 > "$TMP/app.zip" || die "Could not decode the embedded payload."
[ -s "$TMP/app.zip" ] || die "The embedded payload is empty — the file was probably truncated in transit."

if command -v ditto >/dev/null 2>&1; then
  ditto -x -k "$TMP/app.zip" "$TMP/app" || die "Could not unpack the embedded payload."
else
  unzip -q "$TMP/app.zip" -d "$TMP/app" || die "Could not unpack the embedded payload."
fi
SRC="$TMP/app"
[ -f "$SRC/package.json" ] && [ -d "$SRC/server" ] || die "The unpacked payload is incomplete."
echo "    Done."

UPDATING=0
[ -d "$DEST" ] && UPDATING=1
if [ "$UPDATING" -eq 1 ]; then
  step "Updating the existing install"
  echo "    Your flows, screens, run history and config snapshots are kept as they are."
else
  step "Installing"
fi

mkdir -p "$DEST" || die "Could not create $DEST"
touch "$DEST/.ntr-write-test" 2>/dev/null || \
  die "$DEST is not writable. The app stores flows, runs and screenshots beside itself — choose a writable location with --dir <path>."
rm -f "$DEST/.ntr-write-test"

# Program files: always refreshed.
for item in server public package.json package-lock.json README.md macos; do
  [ -e "$SRC/$item" ] || continue
  rsync -a --exclude '.DS_Store' "$SRC/$item" "$DEST/" || die "Copy of $item failed."
done

# Data folders: seeded on a fresh install, never clobbered on an update.
for item in flows screen-shots; do
  [ -e "$SRC/$item" ] || continue
  rsync -a --ignore-existing --exclude '.DS_Store' "$SRC/$item" "$DEST/" || die "Copy of $item failed."
done

if [ -f "$SRC/macos/NTR Automation.command" ]; then
  cp "$SRC/macos/NTR Automation.command" "$DEST/$APP_NAME.command" || die "Could not place the launcher."
  chmod +x "$DEST/$APP_NAME.command"
fi
if [ -f "$SRC/macos/start.command" ]; then
  cp "$SRC/macos/start.command" "$DEST/start.command" && chmod +x "$DEST/start.command"
fi
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
echo "    Files in place."

# ----------------------------------------------------------------- dependencies
step "Installing Node dependencies (this can take a minute)"
( cd "$DEST" && npm install --no-fund --no-audit --omit=dev ) || \
  die "npm install failed. Check your network connection, then re-run this installer."

step "Browser for web flows (optional, ~150 MB download)"
if ask "Download Chromium now, for flows that run against a website?" no; then
  ( cd "$DEST" && npx --yes playwright install chromium ) || warn "Chromium install failed; run 'npx playwright install chromium' later."
else
  echo "    Skipped. Run this later if you need web flows:"
  echo "      cd \\"$DEST\\" && npx playwright install chromium"
fi

# ----------------------------------------------------------------------- finish
hr
echo "  Ready: $DEST"
hr
echo
echo "  To start it:  open \\"$DEST\\" and double-click \\"$APP_NAME.command\\""
echo "  Then browse:  http://localhost:4477"
echo
echo "  Plug the terminal in over USB, accept the RSA prompt on its screen,"
echo "  and it appears in the Device dropdown."
echo

if ask "Start it now?"; then
  open "$DEST/$APP_NAME.command"
else
  read -r -p "Press Return to close."
fi
exit 0

${MARKER}
${payload}
`;

// LF endings, no BOM — the shell will not tolerate either.
writeFileSync(OUT, script.replace(/\r\n/g, "\n"), { encoding: "utf8" });
const kb = (readFileSync(OUT).length / 1024).toFixed(0);
console.log(`\nWrote ${OUT} (${kb} KB)`);
console.log("Copy that single file to the Mac and run:  bash install-ntr-macos.command");

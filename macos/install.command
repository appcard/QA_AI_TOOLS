#!/bin/bash
# NTR Automation — macOS installer.
#
#   Double-click this file, or from Terminal:   bash install.command
#
# Sets the app up where its files already are — no sudo, nothing moved. Checks
# prerequisites, installs the Node dependencies, and leaves a double-clickable
# launcher next to them. Re-running it is safe: your flows, screens, run history
# and config snapshots are never overwritten.
#
# If it only finds a zip (nothing unpacked), it unpacks that next to the archive.
#
# Flags:  --yes          accept every prompt (unattended)
#         --dir <path>   copy the app there instead of using it in place
set -uo pipefail

APP_NAME="NTR Automation"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ASSUME_YES=0
SRC=""
ARCHIVE=""
FROM_ARCHIVE=0
IN_PLACE=0

# By default the app is set up where its files already are. INSTALL_DIR or --dir
# override that and copy it elsewhere.
DEST="${INSTALL_DIR:-}"
DEST_EXPLICIT=0
[ -n "$DEST" ] && DEST_EXPLICIT=1

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1; shift ;;
    --dir) DEST="$2"; DEST_EXPLICIT=1; shift 2 ;;
    *) echo "Unknown option: $1"; exit 2 ;;
  esac
done

hr() { printf '=%.0s' {1..52}; echo; }
step() { echo; echo "==> $*"; }
warn() { echo "    ! $*"; }
die() { echo; echo "[ERROR] $*"; echo; read -r -p "Press Return to close."; exit 1; }

# Yes/no prompt. Returns 0 for yes. Defaults to yes unless $2 is "no".
ask() {
  local prompt="$1" default="${2:-yes}" reply
  if [ "$ASSUME_YES" -eq 1 ]; then return 0; fi
  if [ "$default" = "no" ]; then
    read -r -p "    $prompt [y/N] " reply
    [[ "$reply" =~ ^[Yy] ]]
  else
    read -r -p "    $prompt [Y/n] " reply
    [[ ! "$reply" =~ ^[Nn] ]]
  fi
}

# A folder is the app if it has both of these.
is_app_root() { [ -f "$1/package.json" ] && [ -d "$1/server" ]; }

# Look for the app relative to wherever this script was run from. Copying just the
# macos/ folder somewhere is a normal thing to do, so don't assume a fixed layout.
find_app_root() {
  local c abs
  for c in "$SCRIPT_DIR/.." "$SCRIPT_DIR" "$PWD" "$PWD/.."; do
    abs="$(cd "$c" 2>/dev/null && pwd)" || continue
    if is_app_root "$abs"; then echo "$abs"; return 0; fi
  done
  # One level down from the usual landing spots (an unzipped folder).
  for c in "$SCRIPT_DIR"/*/ "$SCRIPT_DIR"/../*/ "$HOME/Desktop"/*/ "$HOME/Downloads"/*/; do
    [ -d "$c" ] || continue
    abs="$(cd "${c%/}" 2>/dev/null && pwd)" || continue
    if is_app_root "$abs"; then echo "$abs"; return 0; fi
  done
  return 1
}

find_archive() {
  local d f
  for d in "$SCRIPT_DIR" "$SCRIPT_DIR/.." "$PWD" "$HOME/Desktop" "$HOME/Downloads"; do
    for f in "$d"/ntr-automation*.zip; do
      [ -f "$f" ] && { echo "$f"; return 0; }
    done
  done
  return 1
}

hr
echo "  $APP_NAME — installer"
hr

[ "$(uname -s)" = "Darwin" ] || die "This installer is for macOS. Detected: $(uname -s)"

SRC="$(find_app_root || true)"

# Nothing unpacked nearby? Find the archive and unpack it ourselves — one script,
# one step, as intended.
if [ -z "$SRC" ]; then
  ARCHIVE="$(find_archive || true)"
  if [ -n "$ARCHIVE" ]; then
    step "Unpacking $(basename "$ARCHIVE")"
    TMP="$(mktemp -d)"
    if command -v ditto >/dev/null 2>&1; then
      ditto -x -k "$ARCHIVE" "$TMP" || die "Could not unpack $ARCHIVE"
    else
      unzip -q "$ARCHIVE" -d "$TMP" || die "Could not unpack $ARCHIVE"
    fi
    if is_app_root "$TMP"; then
      SRC="$TMP"
    else
      # The archive may contain a single wrapping folder.
      found="$(find "$TMP" -maxdepth 3 -name package.json -print 2>/dev/null | head -n 1)"
      [ -n "$found" ] && is_app_root "$(dirname "$found")" && SRC="$(cd "$(dirname "$found")" && pwd)"
    fi
    if [ -n "$SRC" ]; then
      FROM_ARCHIVE=1
      echo "    Unpacked to a temporary folder."
    fi
  fi
fi

if [ -z "$SRC" ]; then
  echo
  echo "[ERROR] Could not find the NTR Automation files (a folder containing"
  echo "        package.json and server/), and no ntr-automation*.zip to unpack."
  echo
  echo "        Looked in:"
  echo "          $SCRIPT_DIR/.."
  echo "          $SCRIPT_DIR"
  echo "          $PWD"
  echo "          ~/Desktop and ~/Downloads (and one level inside each)"
  echo
  echo "        Fix: put ntr-automation-macos.zip next to this script (or on your"
  echo "        Desktop) and run it again — it will unpack the archive itself."
  echo
  read -r -p "Press Return to close."
  exit 1
fi

# Where it ends up: in place by default. If the files only exist inside a temp
# unpack, "in place" has no meaning, so land next to the archive instead.
if [ "$DEST_EXPLICIT" -eq 0 ]; then
  if [ "$FROM_ARCHIVE" -eq 1 ]; then
    DEST="$(cd "$(dirname "$ARCHIVE")" && pwd)/$APP_NAME"
  else
    DEST="$SRC"
    IN_PLACE=1
  fi
fi
[ "$DEST" = "$SRC" ] && IN_PLACE=1

echo "  From: $SRC"
if [ "$IN_PLACE" -eq 1 ]; then
  echo "  To:   $DEST  (in place — no copy)"
else
  echo "  To:   $DEST"
fi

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

# adb is only needed to drive a physical terminal; web flows work without it.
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

# ---------------------------------------------------------------------- placing
if [ "$IN_PLACE" -eq 1 ]; then
  step "Setting up in place"
  echo "    Using the files where they already are — nothing is copied or moved."
  # Refuse a read-only location now rather than failing later on first write.
  if ! touch "$DEST/.ntr-write-test" 2>/dev/null; then
    die "$DEST is not writable. The app stores flows, runs and screenshots beside itself — move the folder somewhere writable (or pass --dir <path>) and try again."
  fi
  rm -f "$DEST/.ntr-write-test"
else
  UPDATING=0
  [ -d "$DEST" ] && UPDATING=1
  if [ "$UPDATING" -eq 1 ]; then
    step "Updating the existing install"
    echo "    Your flows, screens, run history and config snapshots are kept as they are."
  else
    step "Installing to $DEST"
  fi

  mkdir -p "$DEST" || die "Could not create $DEST"

  # Program files: always refreshed.
  for item in server public package.json package-lock.json README.md macos; do
    [ -e "$SRC/$item" ] || continue
    rsync -a --exclude '.DS_Store' "$SRC/$item" "$DEST/" || die "Copy of $item failed."
  done

  # Data folders: seed them on a fresh install, never clobber existing files.
  for item in flows screen-shots; do
    [ -e "$SRC/$item" ] || continue
    rsync -a --ignore-existing --exclude '.DS_Store' "$SRC/$item" "$DEST/" || die "Copy of $item failed."
  done
fi

# The launcher may sit in the source tree or right next to this installer.
LAUNCHER=""
for cand in "$SRC/macos/NTR Automation.command" "$SCRIPT_DIR/NTR Automation.command" "$SRC/NTR Automation.command"; do
  [ -f "$cand" ] && { LAUNCHER="$cand"; break; }
done
[ -n "$LAUNCHER" ] || die "Could not find the launcher (\"NTR Automation.command\")."
# In place, the launcher may already BE the target — copying a file onto itself fails.
if [ "$LAUNCHER" != "$DEST/$APP_NAME.command" ]; then
  cp "$LAUNCHER" "$DEST/$APP_NAME.command" || die "Could not place the launcher."
fi

# start.command — the plain "just run it" script, next to the app.
for cand in "$SRC/macos/start.command" "$SCRIPT_DIR/start.command" "$SRC/start.command"; do
  if [ -f "$cand" ] && [ "$cand" != "$DEST/start.command" ]; then
    cp "$cand" "$DEST/start.command" && chmod +x "$DEST/start.command"
    break
  fi
done
chmod +x "$DEST/$APP_NAME.command" "$DEST/macos/install.command" 2>/dev/null || true

# A quarantine flag on files that arrived in a zip makes macOS refuse to launch
# them; clearing it on our own install directory keeps first launch friction-free.
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

echo "    Files in place."

# ----------------------------------------------------------------- dependencies
step "Installing Node dependencies (this can take a minute)"
( cd "$DEST" && npm install --no-fund --no-audit --omit=dev ) || \
  die "npm install failed. Check your network connection, then re-run this installer."

# Playwright's Chromium is a large download and only web flows (target:"web")
# need it, so it stays opt-in.
step "Browser for web flows (optional, ~150 MB download)"
if ask "Download Chromium now, for flows that run against a website?" no; then
  ( cd "$DEST" && npx --yes playwright install chromium ) || warn "Chromium install failed; run 'npx playwright install chromium' later."
else
  echo "    Skipped. Run this later if you need web flows:"
  echo "      cd \"$DEST\" && npx playwright install chromium"
fi

# ----------------------------------------------------------------------- finish
hr
if [ "$IN_PLACE" -eq 1 ]; then
  echo "  Ready in: $DEST"
else
  echo "  Installed to: $DEST"
fi
hr
echo
echo "  To start it:  open \"$DEST\" and double-click \"$APP_NAME.command\""
echo "  Then browse:  http://localhost:4477"
echo
echo "  Plug in the terminal over USB, accept the RSA prompt on its screen,"
echo "  and it appears in the Device dropdown."
echo

if ask "Start it now?"; then
  open "$DEST/$APP_NAME.command"
else
  read -r -p "Press Return to close."
fi

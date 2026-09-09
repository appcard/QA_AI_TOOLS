#!/bin/bash
# Build a distributable .dmg for NTR Automation. MUST run on macOS: it uses
# hdiutil, which only exists there.
#
#   bash macos/build-dmg.sh                # lean image, deps installed on first run
#   bash macos/build-dmg.sh --bundle-deps  # bigger image, no network needed later
#
# Output: ntr-automation-<version>.dmg in the project root.
set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
  echo "[ERROR] This must run on macOS — hdiutil is not available on $(uname -s)."
  exit 1
fi

cd "$(dirname "$0")/.."          # project root
ROOT="$PWD"
APP_NAME="NTR Automation"
VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo 1.0.0)"
DMG="$ROOT/ntr-automation-$VERSION.dmg"
BUNDLE_DEPS=0
[ "${1:-}" = "--bundle-deps" ] && BUNDLE_DEPS=1

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/dmg/$APP_NAME"
mkdir -p "$STAGE"

echo "Staging files..."
# Ship the app and its data (flows, screens); leave behind run history, logs and
# any host-specific node_modules.
rsync -a \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'runs' \
  --exclude 'macos' \
  --exclude 'start.bat' \
  --exclude 'config-snapshots.json' \
  --exclude 'server-run.log' \
  --exclude 'server-run.err' \
  --exclude '*.zip' \
  --exclude '.DS_Store' \
  "$ROOT/" "$STAGE/"

cp "$ROOT/macos/NTR Automation.command" "$STAGE/$APP_NAME.command"
chmod +x "$STAGE/$APP_NAME.command"
cp "$ROOT/macos/README-macOS.md" "$STAGE/README.md"

if [ "$BUNDLE_DEPS" -eq 1 ]; then
  echo "Installing dependencies into the bundle (--bundle-deps)..."
  ( cd "$STAGE" && npm install --no-fund --no-audit --omit=dev )
  echo "NOTE: Playwright's Chromium lives in ~/Library/Caches/ms-playwright and is"
  echo "      NOT bundled. Web flows will prompt for 'npx playwright install chromium'."
fi

# Dragging to /Applications is the expected install gesture; the symlink makes it
# a drag across one window.
ln -s /Applications "$WORK/dmg/Applications"

echo "Creating disk image..."
rm -f "$DMG"
hdiutil create \
  -volname "$APP_NAME" \
  -srcfolder "$WORK/dmg" \
  -fs HFS+ \
  -format UDZO \
  -ov \
  "$DMG" >/dev/null

echo
echo "Built: $DMG"
du -h "$DMG" | awk '{print "Size:  " $1}'
echo
echo "Distribution note: the image is unsigned, so the first launch needs"
echo "right-click -> Open (or: xattr -dr com.apple.quarantine \"/Applications/$APP_NAME\")."

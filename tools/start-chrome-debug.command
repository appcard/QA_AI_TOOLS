#!/bin/bash
# macOS counterpart of start-chrome-debug.cmd. Starts Chrome with remote
# debugging on, so web flows can attach and open a tab in this same browser
# session (Settings -> Flows -> "Attach to Chrome").
# Chrome 136+ refuses --remote-debugging-port on the normal profile folder, so
# this uses a dedicated one at ~/Library/Application Support/Google/Chrome-DebugProfile
# (the same default the server uses). First run only: in the window that opens,
# install the 1Password extension from the Chrome Web Store and sign in to it
# (a fresh profile has no extensions, so the passkey prompt would otherwise
# offer nothing). It all persists in that folder from then on.
#
# Chrome must not already be running with this profile. Extra args are passed on.
DBG_DIR="${WEB_CHROME_USER_DATA_DIR:-$HOME/Library/Application Support/Google/Chrome-DebugProfile}"
open -na "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir="$DBG_DIR" "$@"

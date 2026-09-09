# NTR Automation — macOS

UI-driven flow automation for NTR Android terminals. Same app as the Windows build;
only the launcher differs.

## Install (one file, recommended)

Copy **`install-ntr-macos.command`** to the Mac — that single file contains the whole
application — then in Terminal:

```sh
cd ~/Desktop            # wherever you put it
bash install-ntr-macos.command
```

It unpacks into a `NTR Automation` folder next to itself, checks Node and adb
(offering Homebrew installs), installs the Node dependencies, and offers to start it.
Nothing else needs to be transferred. Re-running it updates the program files and
leaves your flows, screens, run history and config snapshots alone.

Options: `--yes` to accept all prompts, `--dir <path>` to unpack elsewhere.

Regenerate the file after changing the app (the payload is a snapshot):

```sh
node macos/make-self-installer.mjs
```

## Install from the archive instead

`macos/ntr-automation-macos.zip` holds the same complete package as a normal archive.
It extracts to a single `NTR Automation` folder with the installer and launcher at its
top level:

```
NTR Automation/
  install.command            <- run this once
  start.command              <- then use this to run the app
  NTR Automation.command     <- same, with prerequisite checks
  README-macOS.md
  package.json  server/  public/  flows/  screen-shots/
  macos/                     <- build-dmg.sh, make-self-installer.mjs
```

```sh
cd ~/Downloads
unzip -o ntr-automation-macos.zip
bash "NTR Automation/install.command"
```

That's it. The installer **sets the app up in the folder you unzipped it into** —
nothing is copied or moved elsewhere. It checks Node and adb (offering to install
them via Homebrew if missing), installs the Node dependencies, puts a
double-clickable launcher next to them, and offers to start it. No sudo required.

Running it again is safe: your flows, screens, run history and config snapshots are
never overwritten.

Options:

```sh
bash macos/install.command --yes              # accept all prompts
bash macos/install.command --dir ~/Applications/"NTR Automation"   # copy elsewhere
```

If you run it with only the `macos` folder present, it looks for
`ntr-automation*.zip` (beside itself, on the Desktop, in Downloads) and unpacks it
into a folder next to that archive.

> The folder must be writable — the app stores flows, run history and screenshots
> beside itself. The installer checks this up front and stops with an explanation
> rather than failing later.

> Use `bash macos/install.command` rather than double-clicking the first time —
> files that arrive in a zip are quarantined and may not have the executable bit,
> which makes double-click fail. The installer clears the quarantine flag on what
> it installs, so the launcher works normally afterwards.

## Starting it

Once installed, either script in the app folder will run it:

| | |
|---|---|
| **`start.command`** | Just starts it. Use this day to day. |
| **`NTR Automation.command`** | Same, but also verifies Node/adb and installs dependencies if they're missing. |

Double-click either, or from Terminal:

```sh
cd ~/Desktop/"NTR Automation"
bash start.command

PORT=5000 bash start.command      # different port
```

Then browse to <http://localhost:4477>. Ctrl+C in the Terminal window stops it.

## Install from a disk image instead

If you'd rather hand out a `.dmg`, build one **on a Mac**:

```sh
bash macos/build-dmg.sh                 # lean
bash macos/build-dmg.sh --bundle-deps   # dependencies included
```

Then drag the `NTR Automation` folder out of the image before running it — a
mounted `.dmg` is read-only, and the app writes flows, run history, screenshots and
config snapshots next to itself. The launcher stops with an explanation if you try
to run it from the image. An unsigned image also needs **right-click → Open** the
first time, or:

```sh
xattr -dr com.apple.quarantine "/Applications/NTR Automation"
```

## Requirements

| | Needed for | Install |
|---|---|---|
| **Node.js 18+** | everything | `brew install node` or [nodejs.org](https://nodejs.org) |
| **adb** (platform-tools) | driving a physical terminal | `brew install --cask android-platform-tools` |
| **Playwright Chromium** | web flows only (`target: "web"`) | `npx playwright install chromium` |

Dependencies (`express`, `ws`, `playwright`) install automatically on first run
unless the image was built with `--bundle-deps`.

## Connecting a terminal

1. Enable USB debugging on the NTR device.
2. Plug it in over USB.
3. Accept the RSA authorization prompt **on the terminal's screen**.
4. Confirm the Mac can see it:
   ```sh
   adb devices -l
   ```
   The device then appears in the app's Device dropdown (polled every 4s, so you
   can hot-swap terminals).

No serial is hardcoded — whatever is plugged in gets used.

## Running

The launcher starts the server and opens <http://localhost:4477>. Use a different
port with:

```sh
PORT=5000 "/Applications/NTR Automation/NTR Automation.command"
```

Point at a specific adb binary with `ADB_PATH=/path/to/adb`. Stop the server with
Ctrl+C in the Terminal window.

## Manual install (no installer script)

If the installer can't find the files, or you'd rather see every step, this does the
same thing in five commands:

```sh
cd ~/Desktop
unzip -o ntr-automation-macos.zip
cd "NTR Automation"
npm install --omit=dev
node server/index.js
```

Then open <http://localhost:4477>. Afterwards you can start it by double-clicking
`NTR Automation.command` in that folder (run `chmod +x "NTR Automation.command"`
once if macOS says it isn't executable).

## Troubleshooting

**"Could not find the NTR Automation files"** — the installer looks next to itself,
one level up, in the current directory, and one level inside `~/Desktop` and
`~/Downloads`; it also unpacks `ntr-automation*.zip` if it finds one. Simplest fix:
put `ntr-automation-macos.zip` on your Desktop next to `install.command` and run it
again, or unzip the archive and run `bash macos/install.command` from inside the
unzipped folder.

**"adb: NOT FOUND"** — device features are disabled; web flows still work. Install
platform-tools per the table above.

**Device dropdown says "No device"** — run `adb devices`. If it shows
`unauthorized`, accept the prompt on the terminal. If it shows nothing, try
another cable/port, then `adb kill-server && adb devices`.

**Port already in use** — something else holds 4477. Find it with
`lsof -nP -iTCP:4477 -sTCP:LISTEN`, or start with a different `PORT`.

**Web flows fail to launch a browser** — run `npx playwright install chromium`
inside the app folder.

**Logs tab shows nothing** — press Start, and check the App package field matches
the app under test. Pressing Start clears the device log buffer, so use
**⭯ Load buffer** to parse activity that already happened.

**Reinstalling / updating** — re-run `bash macos/install.command` from the unzipped
folder. It refreshes `server/`, `public/` and the launcher, and never overwrites
`flows/`, `screen-shots/`, `runs/` or `config-snapshots.json`.

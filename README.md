# NTR Automation

A UI-driven flow-automation tool for **NTR Android terminal devices** (Android 5 & 12).
It drives whatever device is plugged in via **ADB** — no device serial is hardcoded, so you
can hot-swap terminals and it picks up the new one automatically.

## What it does

- **Live device detection** — lists attached devices with model + Android version, auto-selects
  the connected one. Swap the cable to a different unit and it switches over (polled every 4s).
- **Flow builder** — build flows as ordered steps (tap by text / resource-id / content-desc,
  type text, key presses, swipes, waits, assertions, screenshots). Edit visually or as raw JSON.
- **Screen inspector** — capture the live screen; click anywhere to add a coordinate tap, or
  "Load elements" to overlay tappable widgets and click one to add a tap-by-text/id step.
  (For non-engineers: point-and-click authoring. For engineers: edit JSON directly.)
- **Run flows** — pick one or several flows, run them in sequence on the active device, watch
  live per-step logs, inline screenshots, and pass/fail badges over a WebSocket.
- **Captures are both screens** — every capture a run makes (a `screenshot` step, and the shot
  taken automatically when a step fails) pairs the main LCD's PNG with the mini panel read from
  the view tree dumped right after it. The **Live device** aside stacks both while a run is going
  (drag the divider to widen it — the width is remembered, double-click resets) —
  the polled main screen, and under it the panel drawn from the engine's latest tree read (it is
  never polled separately: a second `uiautomator` dump racing the run's own is what these
  terminals fail on). The Run tab shows the two side by side; **History → Screens**
  reopens them for a finished run, rebuilt from the persisted run. A main-only report would hide
  half of what the terminal showed.
- **Two screens** — the terminal has a main 800×1280 Android display and a 480×320 mini LCD.
  The mini panel is a vendor device (`android.pt.MiniLcd`), not an Android display: `screencap`
  can't see it, but its views are a subtree of the *same* window, under
  `activity_main_mini_screen`. The tool tags every parsed element with `screen: "main" | "mini"`,
  reports what the mini panel is showing — named from its resource-ids, falling back to text
  patterns on the Android 12 firmware, which builds the panel without ids — and warns when a
  step targets a mini element — both
  screens share one coordinate space and the main one wins hit-testing, so such a tap silently
  lands on a different control.
- **📸 Screenshot** (topbar) — saves one PNG of both screens: the main LCD as `screencap`
  returns it, and below it the mini panel drawn from its view subtree (bounds + text, with
  dashed placeholders where images sit). The drawn half is labelled as such — it is a
  wireframe of the panel, not a capture, because no capture is possible. When a dialog is on
  top, uiautomator dumps only that window, so the mini half says the subtree wasn't in reach.
- **Logs** — three views over the device's logcat. **User actions** (the default) is a readable
  timeline: the steps the flow drives on the terminal, plus the calls, restarts and errors the
  terminal itself reports. Every entry is marked `MAIN`, `MINI` or device-wide. **App log** is raw logcat for one package, filtered by level and the
  noise list. **Full log** is every process on the device, unfiltered. Alongside them, the
  **Session data** panel reconstructs the backend payloads from the app's own HTTP logging —
  which needs `http_logs_enabled` on the terminal's AWS IoT shadow; without it the panel says so.
- **History** — every run is recorded with status and artifacts.
- **Settings** — the ops knobs that used to be env-var-only (API token, bind address, run
  retention, the run watchdog, login phone, and more — see [Ops knobs](#ops-knobs)), plus
  device naming and Wi-Fi pairing, all editable from one tab instead of `start.bat` and two
  top-bar popups.

## Requirements

- Node.js 18+ (tested on 22)
- `adb` on PATH (Android platform-tools) — already detected on this machine
- USB debugging enabled on the NTR device (a cable is needed for the first connection
  only — see [Wireless terminals](#wireless-terminals-no-usb-cable))

## Run

```powershell
npm install
npm start
```

Then open **http://localhost:4477**. Plug in a device, authorize the RSA prompt on the terminal,
and it appears in the device dropdown.

Change the port with `PORT`, or point at a specific adb with `ADB_PATH`:

```powershell
$env:PORT="5000"; $env:ADB_PATH="C:\path\to\adb.exe"; npm start
```

### From the terminal

With the server running, a flow can be started without the web page:

```bash
npm run flow -- keypad-terms-and-privacy-links --device 0123456789ABCDEF
npm run flow -- before-you-pay-apply-missed-coupon --device 192.168.1.82:5555 --var item=10003
```

It goes through the server exactly like the **Run** button: the same device lock, run history,
screenshots and failure reports under `runs/<runId>/`. It prints each step as it runs and exits `0`
when every flow passed, `1` when one failed or the run was stopped (Ctrl-C asks the server to stop
it), and `2` on a usage or connection problem, so a script or a CI job can act on the result.

| Option | Meaning |
|---|---|
| `--device <serial>` | Terminal to run on. Needed when more than one is attached; the error lists them. |
| `--var name=value` | Sets a flow variable for this run only (repeatable). Wins over the flow's own value, pool or generator. |
| `--version <build>` | NTR build the run is recorded against. Default: the `versionName` installed on the terminal. |
| `--repeat <n>` | Runs the selection n times, like the Run dialog. |
| `--verbose` | Also prints each step's own log lines. |
| `--server <url>`, `--token <token>` | Server address (default `http://127.0.0.1:$PORT`) and API token (default `NTR_API_TOKEN`). |

`POST /api/run` takes the same two additions: `vars` (`{ "name": "value" }`) and
`ntrVersionFromDevice: true`.

### Checking every flow

```bash
npm run validate-flows                    # flows/
npm run validate-flows -- --dir <folder>  # another checkout's flows
```

Runs the save-time validator on every flow and adds what only shows across flows: an `includeFlow`
naming a flow that doesn't exist, a `{{variable}}` that no flow in the include chain declares and no
step sets, a flow file whose `id` doesn't match its name, and a file that isn't valid JSON. A declared
variable left blank is a warning while the flow is unapproved (it is waiting for its test data) and
an error once it is approved. Exits `1` on any error.


## Settings tab

All of the knobs below can be set from the app itself — the **Settings** tab —
instead of editing `start.bat` or setting env vars by hand. It also gathers
device naming and Wi-Fi pairing (previously two separate top-bar popups) into
one place.

Precedence for every setting is: an env var set outside the app (still the
right tool for CI/automation) **>** whatever's saved from Settings
(`settings.json`, gitignored — it can hold the API token and a phone number)
**>** the built-in default. A field the Settings form shows greyed out is
locked by an env var; edit that instead.

Most settings apply immediately — no restart. `Bind address`, `Port` and
`adb path` are the exception (the server already bound to the old values by
the time you save): change one and the tab shows a **Restart now** button,
which reuses the same restart the top bar's ⟳ button does.

## Ops knobs

Settable from the Settings tab (above) or, same as before, as an env var:

| Env | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address *(restart to apply)* |
| `PORT` | `4477` | HTTP port *(restart to apply)* |
| `ADB_PATH` | `adb` on PATH | Platform-tools override *(restart to apply)* |
| `NTR_API_TOKEN` | _(off)_ | Shared secret for `/api` + `/ws` + `/runs` + `/screen-shots` |
| `RUNS_KEEP_MAX` | `50` | Max run folders kept on disk (oldest pruned) |
| `NTR_LOGIN_PHONE` | _(required for login flow)_ | Phone used by *Login with existing user…* |
| `NTR_RUN_MAX_MS` | `1800000` (30 min) | Hard ceiling on a single run before it's force-stopped |
| `NTR_MAX_STEP_TIMEOUT_MS` | `120000` (2 min) | Cap on any one step's wait/assert timeout, however the flow JSON sets it |
| `NTR_REPLAY_HOST_SUFFIX` | `appcard.com` | Comma-separated hostname suffixes `/api/http-replay` may forward captured auth headers to |

```powershell
$env:NTR_LOGIN_PHONE="4132300000"; npm start
npm test
```

Flow saves are validated (`server/flow-validate.js`) — unknown step types are rejected.
| `PORT` | `4477` | HTTP port |

NTR flows default to app package `com.appcard.androidterminal` when `appId` is blank.

## Security (local network)

By default the server binds **127.0.0.1** only (not reachable from other machines).

```powershell
# Optional: require a shared secret for /api and /ws
$env:NTR_API_TOKEN="your-long-random-string"; npm start
# In the browser: open http://127.0.0.1:4477/?token=your-long-random-string
# (the token is stored in localStorage as ntrApiToken)

# Only if you must expose on the LAN — also set NTR_API_TOKEN
$env:HOST="0.0.0.0"; $env:NTR_API_TOKEN="..."; npm start
```

`runs/`, `config-snapshots.json`, and device pairing files can contain phone numbers and
merchant/config payloads — they are listed in `.gitignore` and should not be shared.

A second run on the same device serial while one is already `running` returns **HTTP 409**.

## Naming a device

Every NTR reports the same model string, so the dropdown is unreadable once more than
one is around. Press **✎** in the top bar (or open **Settings → Devices**) to give the
selected terminal a name ("Lane 3", "QA bench"); it then labels the dropdown, run history
and saved screenshots. Settings → Devices lists every currently-attached unit, so you can
rename more than one without reconnecting each in turn. Names can also be typed while
pairing or connecting in Settings' Wireless section.

A name belongs to the *unit*, not to the connection: it is keyed by the hardware serial
(`ro.serialno`), so it survives the same terminal being on a cable one day and on Wi-Fi
the next, and it survives a DHCP address change. Stored in `device-names.json`, which
also records every adb serial a unit has answered to — that is how a run from last week,
which only saved a serial, still shows the right name today.

## Wireless terminals (no USB cable)

Everything the app does goes through adb, and adb speaks TCP as happily as USB — a
network-attached terminal is just a device whose serial is `<ip>:<port>`. Use the
**📶 Wireless** button in the top bar (it opens **Settings**, where pairing now lives
alongside the rest of the app's settings):

1. Plug the terminal in once, select it in the device dropdown, and press
   **Pair over Wi-Fi**. The app reads the terminal's LAN address, restarts its adbd
   on port 5555, connects to it and remembers it.
2. Unplug the cable. The terminal stays in the dropdown (marked 📶) and every
   feature — inspector, screenshots, logcat, runs, the on-device A/B report — works
   unchanged.

Paired terminals are stored in `wireless-devices.json` and re-attached automatically:
the server retries `adb connect` every 20s for any remembered terminal that isn't
currently online, so a reboot or a Wi-Fi blip reconnects itself. **Connect by address**
attaches a terminal by IP without pairing, for a unit already listening on TCP.

Caveats:

- The PC and the terminal must be on the same network. If pairing fails, the error
  names every address it tried; check them with `adb connect <ip>:5555` rather than
  `ping`, since these networks drop ICMP while passing TCP perfectly well. Terminals
  often hold a VPN address as well as a Wi-Fi one — pairing tries all of them and
  keeps the first that answers.
- The first connect after adbd restarts can take ten seconds or more (later ones are
  instant). Pairing waits it out and re-checks `adb devices` before giving up, because
  a timed-out `adb connect` often lands anyway — killing the command does not cancel
  the work the adb server is already doing.
- These terminals run Android 5–8, which predates Android 11's Wireless Debugging
  pairing — so the first pairing genuinely needs the cable.
- Rebooting the terminal drops it back to USB-only adb unless the device is rooted;
  the app tries to persist `persist.adb.tcp.port` and tells you which case you got.
  If it says re-pair, plug in once and press **Pair over Wi-Fi** again.
- Screencaps and UI dumps travel over Wi-Fi, so the inspector refreshes a little
  slower than on a cable.

## macOS

The app runs natively on macOS. From a checkout, double-click **`start.command`** (the
macOS counterpart of `start.bat`) or run `./start.command`; it installs dependencies on
first run and opens the browser. `PORT=5000 ./start.command` changes the port.

- Chrome is found in `/Applications` (or `~/Applications`); override with `WEB_CHROME_PATH`.
- The automation Chrome profile defaults to
  `~/Library/Application Support/Google/Chrome-DebugProfile`.
  `tools/start-chrome-debug.command` starts Chrome on it with remote debugging on.
- ffmpeg (failure videos) is picked up from Homebrew or PATH: `brew install ffmpeg`.
- adb: `brew install --cask android-platform-tools`.
- `node_modules` is platform-specific — after copying the folder from Windows, delete it
  and run `npm install`.

To set up a Mac without a checkout, copy the single file **`install-ntr-macos.command`** to
the Mac (it has the whole app embedded) and run:

```sh
bash install-ntr-macos.command
```

It unpacks beside itself, checks prerequisites, installs dependencies and starts the
app. Regenerate that file after code changes with `node macos/make-self-installer.mjs`.

See **[macos/README-macOS.md](macos/README-macOS.md)** for the archive-based install,
or `bash macos/build-dmg.sh` to build a `.dmg` (macOS only — needs `hdiutil`).

## Flow format

Flows live as JSON files in `flows/`. Each flow:

```json
{
  "name": "Sale flow",
  "appId": "com.ntr.terminal",
  "steps": [
    { "type": "launchApp", "wait": 2500 },
    { "type": "waitForText", "value": "Sale", "timeout": 10000 },
    { "type": "tapText", "value": "Sale" },
    { "type": "inputText", "value": "1000" },
    { "type": "tapText", "value": "Confirm" },
    { "type": "assertVisible", "value": "Approved" },
    { "type": "screenshot", "name": "approved" }
  ]
}
```

### Step types

| Type | Params | Notes |
|---|---|---|
| `launchApp` | `appId?`, `wait?` | Blank appId = flow default |
| `forceStop` | `appId?` | |
| `tapText` / `tapId` / `tapDesc` | `value`, `exact?` | Finds element in UI hierarchy, taps its center |
| `tap` | `x`, `y` | Absolute coordinates |
| `inputText` | `value` | |
| `pressKey` | `key` | back/home/enter/tab/del/menu |
| `swipe` | `x1`,`y1`,`x2`,`y2`,`duration?` | |
| `wait` | `ms` | Fixed delay |
| `waitForText` / `waitForId` | `value`, `timeout?`, `exact?` | Polls the UI hierarchy |
| `assertVisible` / `assertNotVisible` | `value`, `by?` (text/id/desc), `exact?` | Fails the flow if not satisfied |
| `screenshot` | `name?` | PNG saved under `runs/<runId>/`; the mini panel is read with it and rides on the run's event log |

Every step accepts an optional `wait` (ms) applied after it runs.

### Session reset (between runs)

After a flow ends, the run puts the terminal back on the keypad so the next one starts from a known
screen. By default it **force-stops the app and relaunches it**, which keeps the app's data: the
terminal stays provisioned and nothing on it is wiped.

The alternative is **clearing the app's storage and cache (`pm clear`) before the relaunch**. Then
nothing survives a test: no logged-in session, and no JBrain client state. JBrain is an MQTT client
inside the app whose state is file-backed; a force-stop leaves that state behind, and on some
terminals the next connect hangs. A wipe costs a cold start (~20 s to the keypad, while the app
re-provisions from the server). Choose it for every run with **Settings → Reset after each test**
(`NTR_RESET_MODE=clear`), or for one flow with `"resetSession": "clear"`.

The reset then waits for the JBrain link and logs where it landed; the run's start logs it too, so a
terminal found disconnected isn't mistaken for something a test did. If the link stays down after
restarts, switch that terminal's runs to `clear`.

Results are not shown on the terminal — they live in the web UI, and the terminal is left sitting on
the keypad.

Per-flow overrides: `"resetSession": "restart"` or `"clear"` (beats the setting), `false` to skip the
reset entirely (the next run then starts wherever this one stopped), and `"resetDelay"` (ms) to
change the pause before it.

Note that a JBrain drop mid-test ends the customer session — the app PATCHes the session away and
the panel returns to "Waiting for the next customer" — so a flaky link to the JBrain host shows up
as a test failing on its next step.

## Architecture

```
public/            Web UI (vanilla JS SPA, no build step)
server/
  index.js         Express REST + WebSocket + run manager
  adb.js           adb CLI wrappers (devices, screencap, uiautomator, input)
  ui-tree.js       uiautomator XML -> element list + element/point finder
  engine.js        Executes a flow's steps, emits live events
  flows-store.js   File-backed flow CRUD
  settings-store.js  File-backed app settings behind the Settings tab
flows/             Saved flows (JSON)
runs/              Run artifacts (screenshots, run.json)
```

## Notes on the engine choice

Flows are authored in the builder or via the screen inspector (point-and-click, or raw JSON).

This uses a **raw-ADB engine** (uiautomator + `input`) rather than Appium/Maestro so it runs with
zero extra toolchain (no Java/Appium/Maestro install) and works identically on Android 5→12.
Element finding uses the accessibility hierarchy, which your terminal app exposes (standard
widgets). If you hit screens with an unreadable hierarchy, add coordinate `tap` steps via the
inspector.

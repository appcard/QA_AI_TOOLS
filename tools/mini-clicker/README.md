# mini-clicker — click the NTR's mini LCD

The mini (clerk-facing) LCD is **not** a second Android display. On this unit:

- `dumpsys display` reports one logical display, 800×1280, `FLAG_DEFAULT_DISPLAY`.
- `getevent -pl` reports one digitizer, `mtk-tpd`, `ABS_MT_POSITION_X max 800`,
  `Y max 1280` — exactly the main panel. The only other input device,
  "DC Input Device", emits `KEY_F1` and nothing else.
- The mini panel is a view subtree *inside the main window*
  (`activity_main_mini_screen`, laid out at `[0,0][480,320]`) that the vendor
  mirrors onto the second physical screen.

So `adb shell input tap` at a mini element's coordinates is swallowed by whatever
main-screen view sits on top. Measured: tapping the setup icon's centre (449,30)
left the view tree byte-identical. `keyevent 131` (F1) also did nothing.

This helper is a self-targeted `Instrumentation` that finds the node through
`UiAutomation` and fires `AccessibilityNodeInfo.ACTION_CLICK`, which invokes the
view's click listener directly and never goes through hit-testing.

## Use

The engine calls it automatically: any `tapText` / `tapId` / `tapDesc` /
`tapIfPresent` whose resolved node is on the mini panel is routed here instead of a
coordinate touch (see `deliverTap` in `server/engine.js`). The server
installs it on a terminal the first time the helper fails to answer there (see
`runHelper` in `server/adb.js`); to do it by hand:

    adb install -r -t tools/mini-clicker/build/mini-clicker.apk

By hand:

    adb shell am instrument -w -e id com.appcard.androidterminal:id/back com.ntr.miniclick/.Clicker
    adb shell am instrument -w -e text "Exit to Settings" com.ntr.miniclick/.Clicker

It prints one line: `OK`, `FAILED`, `NOT_FOUND`, `NOT_CLICKABLE` or `ERROR …`,
followed by the selector. Without the helper installed, mini taps fall back to the
old coordinate touch and the run logs the "adb can only touch the main panel"
warning, so nothing breaks silently.

## Rebuild

`./build.sh` — needs a JDK plus an Android SDK with `platforms/android-31` and
`build-tools`. No Gradle and no network: the only compile dependency is
`android.jar`, so there is no androidx/uiautomator AAR to fetch.

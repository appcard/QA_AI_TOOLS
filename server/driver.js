// A Driver is the single abstraction the flow engine (engine.js) talks to. Each
// target — the NTR Android terminal today, a web browser next — implements the
// same surface, so the engine never references a specific device technology.
//
// The engine only ever calls the methods below; it holds no `serial` and never
// imports adb directly. To add a new target, write a module that returns an
// object with these methods and wire it into `createDriver`.
//
//   Element model
//     dumpTree()      -> node[]   parsed elements in the shape ui-tree.js produces
//     screenshot()    -> Buffer   PNG bytes of the current screen
//   Actions
//     tap(x, y)                   tap a screen point (element centers are used)
//     inputText(text)             type text into the focused field
//     pressKey(code)              press a key (Android keycode; web maps as needed)
//     swipe(x1, y1, x2, y2, ms)   swipe/drag between two points
//   App lifecycle
//     launch(appId)               bring the app/page to the foreground
//     forceStop(appId)            hard-stop the app (web: no-op)
//     clearData(appId)            stop the app and wipe its storage/cache (optional)
//     currentContext()           -> string|null   foreground package / current url
//   Run lifecycle & reporting (best-effort; never throw)
//     beginRun()                  prepare the target before a run's flows execute
//     collectErrors()            -> object[]   error-level diagnostics from the run
//     notify(title, text)         surface a short result message on the target
import * as adb from "./adb.js";
import { parseNodes } from "./ui-tree.js";
import { createWebDriver } from "./web-driver.js";

// The NTR driver: an Android terminal driven through the adb CLI. Every method
// is bound to one device serial and simply delegates to adb.js — the existing,
// battle-tested device layer — so NTR behavior is unchanged by the abstraction.
function createNtrDriver({ serial }) {
  return {
    target: "ntr",
    serial,

    // --- element model ---
    async dumpTree() {
      return parseNodes(await adb.uiDumpXml(serial));
    },
    screenshot() {
      return adb.screencap(serial);
    },

    // --- actions ---
    tap(x, y) {
      return adb.inputTap(serial, x, y);
    },
    inputText(text) {
      return adb.inputText(serial, text);
    },
    pressKey(code) {
      return adb.inputKeyevent(serial, code);
    },
    swipe(x1, y1, x2, y2, ms) {
      return adb.inputSwipe(serial, x1, y1, x2, y2, ms);
    },

    // --- app lifecycle ---
    launch(appId) {
      return adb.launchApp(serial, appId);
    },
    forceStop(appId) {
      return adb.forceStop(serial, appId);
    },
    // Stop the app *and* wipe its storage/cache. See adb.clearAppData: this is what
    // resets the terminal's JBrain link, which survives a plain force-stop.
    clearData(appId) {
      return adb.clearAppData(serial, appId);
    },
    // What the target is "showing" now — the foreground package on Android.
    currentContext() {
      return adb.currentPackage(serial);
    },

    // --- run lifecycle & reporting (best-effort) ---
    // Before a run's flows execute: clear any leftover run-end notification shade
    // sitting over the app, and reset the log buffer so end-of-run diagnostics
    // only reflect this run.
    async beginRun() {
      await adb.collapseStatusBar(serial);
      await adb.clearLogcat(serial);
    },
    // Error-level device logs produced during the run (raw lines; the caller
    // groups them for the report).
    collectErrors() {
      return adb.logcatErrors(serial);
    },
    // Surface a short result message on the target itself.
    notify(title, text) {
      return adb.showMessage(serial, title, text);
    },
  };
}

/**
 * Build the driver for a run target.
 * @param {object} opts
 * @param {"ntr"|"web"} opts.target   which target to drive
 * @param {string} [opts.serial]      device serial (ntr)
 * @param {boolean} [opts.headless]   run the browser without a window (web)
 */
export function createDriver({ target = "ntr", serial, headless } = {}) {
  if (target === "ntr") return createNtrDriver({ serial });
  if (target === "web") return createWebDriver({ headless });
  throw new Error(`Unknown driver target "${target}"`);
}

import * as adb from "./adb.js";
import { parseNodes, miniSnapshot } from "./ui-tree.js";

/**
 * The mini panel's subtree out of a tree we already have — falling back to a dump of
 * every window when it isn't there.
 *
 * `uiautomator dump` returns the top window only, so any dialog on the main screen
 * hides the mini subtree that lives in the activity underneath. That reads as "the
 * panel went blank" when the panel is in fact showing something (often the dialog's
 * own mini counterpart, which is exactly the interesting case). The helper
 * instrumentation can read every window — see adb.dumpAllWindowsXml — so ask it
 * before reporting the panel unreadable. Costs a second and a half, so it only runs
 * when the cheap read came up empty.
 */
export async function readMini(nodes, serial) {
  const first = miniSnapshot(nodes);
  if (first.mini || !serial) return first;
  try {
    const all = miniSnapshot(parseNodes(await adb.dumpAllWindowsXml(serial)));
    if (all.mini) return all;
    // Every visible window, and the panel is in none of them: the window on top
    // covers the whole screen, so Android stops reporting the activity behind it to
    // accessibility at all. Nothing can read the panel's text in that state.
    return { mini: null, note: "the window on top covers the screen, which hides the panel's own window from accessibility" };
  } catch (e) {
    // The helper is optional: without it the panel is simply unreadable right now.
    return { mini: null, note: `${first.note} — and the all-windows dump failed (${e.message})` };
  }
}

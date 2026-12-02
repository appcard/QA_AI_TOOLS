import * as adb from "./adb.js";
import { parseNodes, miniSnapshot, miniLayoutSnapshot } from "./ui-tree.js";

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
 *
 * A window that covers the whole screen (the Redeemed History dialog, the screens a
 * redeem opens) defeats that too: Android drops a fully covered window from the
 * list. The panel has still changed, so the last resort is the activity's own view
 * dump — layout without text (see miniLayoutSnapshot) — which shows the panel as it
 * now is instead of leaving the frame from before the dialog on screen. That dump is
 * quick and also says how big the activity's window is, so it is taken first: when
 * the window on top is that big the helper has nothing to find, and is not asked.
 */
export async function readMini(nodes, serial) {
  const first = miniSnapshot(nodes);
  if (first.mini || !serial) return first;
  const layout = await adb.activityTopDump(serial).then(miniLayoutSnapshot).catch((e) => {
    console.warn(`mini read on ${serial}: ${first.note}; activity dump failed: ${e.message}`);
    return { mini: null };
  });
  const top = nodes[0] && nodes[0].bounds;
  const covered = Boolean(layout.window && top &&
    top.x2 - top.x1 >= layout.window.w && top.y2 - top.y1 >= layout.window.h);
  if (!covered) {
    try {
      const all = miniSnapshot(parseNodes(await adb.dumpAllWindowsXml(serial)));
      if (all.mini) return all;
    } catch (e) {
      // The helper is optional: without it the layout is all there is to show. The
      // note is drawn in the panel's place, so keep it to what a tester can act on.
      console.warn(`mini read on ${serial}: ${first.note}; all-windows dump failed: ${e.message}`);
      if (!layout.mini) return { mini: null, note: `Mini panel not read for this capture — ${e.message}` };
    }
  }
  if (layout.mini) return { mini: layout.mini, note: layout.note };
  // Every visible window, and the panel is in none of them: the window on top
  // covers the whole screen, so Android stops reporting the activity behind it to
  // accessibility at all. Nothing can read the panel's text in that state.
  return { mini: null, note: "the window on top covers the screen, which hides the panel's own window from accessibility" };
}

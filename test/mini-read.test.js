import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNodes } from "../server/ui-tree.js";
import { readMini } from "../server/mini-read.js";

const tree = (inner) => parseNodes(
  `<hierarchy rotation="0"><node index="0" class="android.widget.FrameLayout" bounds="[0,0][800,1280]">${inner}</node></hierarchy>`
);
const miniSubtree =
  `<node index="0" resource-id="com.appcard.androidterminal:id/activity_main_mini_screen" class="android.widget.FrameLayout" bounds="[0,0][480,320]">` +
  `<node index="0" text="Waiting for the next customer" resource-id="com.appcard.androidterminal:id/mini_view_welcome_text" class="android.widget.TextView" bounds="[0,105][480,214]" /></node>`;

describe("readMini", () => {
  it("uses the tree it was given when the subtree is there", async () => {
    // No serial is needed and no fallback dump may be attempted on this path.
    const { mini } = await readMini(tree(miniSubtree), null);
    assert.equal(mini.view, "Welcome");
  });

  it("reports the panel unreadable rather than dumping when there is no device", async () => {
    const { mini, note } = await readMini(tree(""), null);
    assert.equal(mini, null);
    assert.match(note, /no mini-LCD subtree/);
  });
});

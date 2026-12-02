import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseNodes, findNode, describeMiniScreen, miniLayoutSnapshot, MINI_ROOT_ID } from "../server/ui-tree.js";

describe("ui-tree", () => {
  it("tags mini vs main screens", async () => {
    const xml = await readFile(new URL("./fixtures/sample-ui.xml", import.meta.url), "utf8");
    const nodes = parseNodes(xml);
    assert.ok(nodes.some((n) => n.screen === "mini"));
    assert.ok(nodes.some((n) => n.screen === "main" && n.text === "3"));
    const mini = describeMiniScreen(nodes);
    assert.equal(mini.view, "Welcome");
  });

  it("prefers exact digit key over phone field containing the digit", async () => {
    const xml = await readFile(new URL("./fixtures/sample-ui.xml", import.meta.url), "utf8");
    const nodes = parseNodes(xml);
    const n = findNode(nodes, { by: "text", value: "3" });
    assert.ok(n);
    assert.equal(n.resourceId.endsWith("/key_3"), true);
    assert.notEqual(n.resourceId.endsWith("/phone_input"), true);
  });

  it("gives a node with no id its nearest ancestor's", () => {
    const xml =
      `<hierarchy><node resource-id="pkg:id/activity_main_mini_screen" class="android.widget.FrameLayout" bounds="[0,0][480,320]">` +
      `<node resource-id="pkg:id/optin_email_container" class="android.widget.LinearLayout" bounds="[30,171][240,248]">` +
      `<node resource-id="" class="android.widget.LinearLayout" bounds="[30,171][66,248]">` +
      `<node resource-id="" class="android.widget.ImageView" bounds="[30,171][66,248]" /></node>` +
      `<node resource-id="pkg:id/tv_optin_email" text="Missing email" class="android.widget.TextView" bounds="[66,171][189,248]" />` +
      `</node></node></hierarchy>`;
    const nodes = parseNodes(xml);
    assert.equal(nodes.find((n) => n.className.endsWith("ImageView")).parentId, "optin_email_container");
    assert.equal(nodes.find((n) => n.text === "Missing email").parentId, "optin_email_container");
    assert.equal(nodes[0].parentId, "");
  });

  // `dumpsys activity top` as the terminal prints it with a full-screen dialog up.
  it("reads the panel's layout, without text, from the activity's view dump", () => {
    const dump = [
      "    View Hierarchy:",
      "      DecorView@266d36b[MainActivity]",
      "        android.widget.LinearLayout{e2b0c1a V.E...... ........ 0,0-800,1280}",
      "      android.widget.FrameLayout{9631292 V.E...... ........ 0,0-480,320 #7f0a0091 app:id/activity_main_mini_screen}",
      "        android.widget.LinearLayout{2a1d9a4 V.E...... ........ 0,64-480,93 #7f0a02ae app:id/mini_view_status_loyalty_layout}",
      "          com.appcard.androidterminal.ui.content_view.styleable_view.StyleableTextViewMini{811d30d V.ED..... ........ 26,0-454,29 #7f0a02ad app:id/mini_view_status_loyalty}",
      "          android.widget.LinearLayout{f24b93c G.E...... ......I. 0,0-0,0 #7f0a02eb app:id/optin_sms_container}",
      "            androidx.appcompat.widget.AppCompatImageView{37b56c5 V.ED..... ......ID 0,0-0,0}",
      "          androidx.appcompat.widget.AppCompatImageView{f222d28 V.ED..... ........ 0,0-36,29}",
      "        com.appcard.androidterminal.ui.content_view.CloseButton{a1c001d VFED..C.. ........ 425,0-469,40 #7f0a0094 app:id/activity_main_mini_view_end_session}",
      "      android.widget.FrameLayout{792a029 V.E...... ........ 0,0-800,1280 #7f0a0096 app:id/activity_main_screen}",
    ].join("\n");
    const { mini, window } = miniLayoutSnapshot(dump);
    assert.deepEqual(window, { w: 800, h: 1280 });
    assert.equal(mini.layoutOnly, true);
    assert.equal(mini.view, "Status");
    const text = mini.nodes.find((n) => n.resourceId.endsWith("/mini_view_status_loyalty"));
    // Bounds are relative to the parent in the dump, absolute in the result.
    assert.deepEqual(text.bounds, { x1: 26, y1: 64, x2: 454, y2: 93 });
    assert.equal(text.className, "android.widget.TextView");
    assert.equal(text.textUnknown, true);
    // A GONE view takes its subtree with it; the main screen is not the panel.
    assert.equal(mini.nodes.filter((n) => n.className.endsWith("ImageView")).length, 1);
    assert.equal(mini.nodes.find((n) => n.className.endsWith("ImageView")).parentId, "mini_view_status_loyalty_layout");
    assert.equal(mini.nodes.some((n) => n.resourceId.endsWith("/activity_main_screen")), false);
    assert.equal(mini.nodes.find((n) => n.resourceId.endsWith("/activity_main_mini_view_end_session")).text, "X");
    assert.equal(miniLayoutSnapshot("nothing here").mini, null);
  });

  it("exports MINI_ROOT_ID", () => {
    assert.equal(MINI_ROOT_ID, "activity_main_mini_screen");
  });
});

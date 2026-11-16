import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toPx, gravity } from "../tools/mini-skin/extract.mjs";

// The two conversions the extracted skin.json hangs on: a wrong unit or a wrong
// gravity bit puts every string on the drawn mini panel in the wrong place.
describe("mini-skin extraction", () => {
  it("keeps px as-is and scales dp/sp at the panel's density", () => {
    assert.equal(toPx("20.000000px"), 20);
    assert.equal(toPx("5.000000dp"), 7.5); // 240dpi
    assert.equal(toPx("16.000000sp"), 24);
    assert.equal(toPx("match_parent"), null);
  });

  it("reads Android gravity flags", () => {
    assert.deepEqual(gravity(0x11), { align: "center", valign: "middle" });
    assert.deepEqual(gravity(0x53), { align: "left", valign: "bottom" });
    assert.deepEqual(gravity(0x35), { align: "right", valign: "top" });
  });

  it("ships a skin the renderer can use", () => {
    const skin = JSON.parse(fs.readFileSync(new URL("../public/mini-skin/skin.json", import.meta.url)));
    // The welcome panel is the one every idle terminal shows.
    assert.equal(skin.views.mini_view_welcome_text.textSize, 48);
    assert.equal(skin.views.mini_view_welcome_device_id.align, "right");
  });
});

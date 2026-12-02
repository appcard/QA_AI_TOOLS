import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toPx, gravity, parseXmlTree, vectorToSvg, cssColor, dumpClass } from "../tools/mini-skin/extract.mjs";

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

  // aapt2's own output for a tinted one-path icon, namespaces and all.
  const vectorDump = [
    "N: android=http://schemas.android.com/apk/res/android (line=1)",
    "  E: vector (line=3)",
    "    A: http://schemas.android.com/apk/res/android:tint(0x01010121)=#ff000000",
    "    A: http://schemas.android.com/apk/res/android:viewportWidth(0x01010402)=24",
    "    A: http://schemas.android.com/apk/res/android:viewportHeight(0x01010403)=24",
    "      E: path (line=4)",
    "        A: http://schemas.android.com/apk/res/android:fillColor(0x01010404)=#ffffffff",
    '        A: http://schemas.android.com/apk/res/android:pathData(0x01010405)="M20,4L4,4z" (Raw: "M20,4L4,4z")',
    "        A: http://schemas.android.com/apk/res-auto:styleable_color(0x7f040330)=2",
  ].join("\n");

  it("reads an xmltree dump into nested elements", () => {
    const [vector] = parseXmlTree(vectorDump);
    assert.equal(vector.name, "vector");
    assert.equal(vector.attrs.viewportWidth, "24");
    assert.equal(vector.children[0].attrs.pathData, "M20,4L4,4z");
    assert.equal(vector.children[0].app.styleable_color, "2"); // res-auto kept apart
  });

  it("rewrites a vector drawable as SVG, tint over the path's own colour", () => {
    const svg = vectorToSvg(parseXmlTree(vectorDump)[0]);
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.match(svg, /<path d="M20,4L4,4z" fill="#000000"\/>/);
  });

  it("splits aapt2's #aarrggbb into colour and opacity", () => {
    assert.deepEqual(cssColor("#ff4f9600"), { color: "#4f9600", opacity: 1 });
    assert.equal(cssColor("#00000000").opacity, 0);
    assert.equal(cssColor("@0x7f060035"), null);
  });

  it("names a custom view by the widget uiautomator reports for it", () => {
    assert.equal(dumpClass("com.appcard.androidterminal.ui.content_view.styleable_view.StyleableTextViewMini"), "TextView");
    assert.equal(dumpClass("com.appcard.androidterminal.ui.content_view.CloseButton"), "Button");
    assert.equal(dumpClass("ImageView"), "ImageView");
  });

  it("ships a skin the renderer can use", () => {
    const skin = JSON.parse(fs.readFileSync(new URL("../public/mini-skin/skin.json", import.meta.url)));
    // The welcome panel is the one every idle terminal shows.
    assert.equal(skin.views.mini_view_welcome_text.textSize, 48);
    assert.equal(skin.views.mini_view_welcome_device_id.align, "right");
    // An icon with no id is reached through its parent, and its file is on disk.
    const icon = skin.views["optin_email_container>ImageView"].image;
    assert.ok(fs.existsSync(new URL("../public/mini-skin/" + skin.images[icon], import.meta.url)));
  });
});

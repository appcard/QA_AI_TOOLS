import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// The flow editor, the inspector, the run log and the server's failure report all
// show stepSentence(). A step type with no sentence falls back to its raw name
// ("tapWhilePresent"), which is exactly the jargon the plain-English rows exist to
// kill — so check every type in the schema actually has one. STEP_TYPES still
// lives in app.js (browser code: it calls init() at the bottom), so lift that one
// piece out of the source; stepSentence is a real module now.
import { stepSentence, humanize } from "../public/step-sentence.js";
const src = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const chunk = (start, end) => { const a = src.indexOf(start); return src.slice(a, src.indexOf(end, a) + end.length); };
const { STEP_TYPES } = new Function(chunk("const STEP_TYPES = {", "\n};") + "return { STEP_TYPES };")();

describe("stepSentence", () => {
  it("has plain English for every step type in the schema", () => {
    for (const type of Object.keys(STEP_TYPES)) {
      const line = stepSentence({ type, value: "Continue", x: 1, y: 2, x1: 1, y1: 2, x2: 3, y2: 4 });
      assert.notEqual(line, type, `${type} has no sentence`);
      assert.match(line, /^[A-Z]/, `${type} should read as a sentence`);
    }
  });

  it("names the target the way the step actually finds it", () => {
    assert.equal(stepSentence({ type: "tapText", value: "Join" }), 'Tap "Join"');
    assert.equal(stepSentence({ type: "assertVisible", by: "id", value: "ok_btn" }), 'Check the element "ok_btn" is on screen');
    assert.equal(stepSentence({ type: "wait", ms: 2500 }), "Wait 2.5 sec");
  });
});

describe("stepSentence resource ids", () => {
  it("drops the package prefix but never cuts ordinary text", () => {
    const line = stepSentence({ type: "tapId", value: "com.appcard.androidterminal:id/tv_terms" });
    assert.equal(line, 'Tap the element "tv_terms"');
    assert.equal(stepSentence({ type: "tapText", value: "Terms/Privacy" }), 'Tap "Terms/Privacy"');
  });
});

// A failed test is read by a person first. Every raw message below is one
// server/engine.js actually throws, or one adb reports when the terminal drops.
describe("humanize", () => {
  it("turns the engine's real errors into sentences", () => {
    const cases = [
      ['No element found where text ~ "Coupons"',
       `couldn't find "Coupons" on the screen`],
      ['Timed out waiting for id="com.appcard.androidterminal:id/dialog_ccpa"',
       `waited for "dialog_ccpa" to appear, but it never did`],
      ['Timed out waiting for id="hdr" — not on screen after 3 swipe(s)',
       `scrolled 3 time(s) looking for "hdr", but it never appeared`],
      ['Expected screen "Add Email Screen" — missing: id="com.appcard.androidterminal:id/view_email_title"',
       `the "Add Email Screen" screen never loaded — "view_email_title" was missing`],
      ['App error dialog: "Network error" — while waiting for id="x"',
       `the app showed an error: "Network error"`],
      ["Could not obtain UI hierarchy: error: closed",
       `couldn't read the screen from the terminal — it stopped responding`],
      ["adb -s 1.2.3.4:5555 shell input tap 1 1 timed out after 30000ms",
       `the terminal didn't answer within 30 sec`],
      ['Expected "Clip" NOT to be visible',
       `"Clip" should have been gone, but it was still on screen`],
    ];
    for (const [raw, want] of cases) assert.equal(humanize(raw), want, raw);
  });

  it("never leaves a package prefix or an empty reason behind", () => {
    assert.equal(humanize(""), "no reason recorded");
    assert.doesNotMatch(humanize("something odd about com.appcard.androidterminal:id/foo"), /:id\//);
  });
});

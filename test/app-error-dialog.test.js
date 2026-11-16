import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runFlow } from "../server/engine.js";

const node = (text) => ({
  text, resourceId: "", contentDesc: "", className: "TextView",
  clickable: false, enabled: true,
  bounds: { x1: 0, y1: 0, x2: 800, y2: 200 }, center: { x: 400, y: 100 },
  screen: "main",
});

const driverShowing = (...texts) => ({
  target: "fake", // skips the NTR start-screen check
  async dumpTree() { return texts.map(node); },
  async tap() {},
  async screenshot() { return Buffer.alloc(0); },
});

const run = (driver, step) =>
  runFlow({ name: "t", resetSession: false, steps: [step] }, driver, { emit() {} });

describe("waitFor vs the app's error dialog", () => {
  it("fails straight away, naming the dialog, instead of timing out", async () => {
    const started = Date.now();
    const r = await run(driverShowing("Temporary problem\nSorry, please try again."),
      { type: "waitForId", value: "pkg:id/dialog_redeem_main_layout", timeout: 10000 });
    assert.equal(r.status, "failed");
    assert.match(r.error, /the app showed an error: "Temporary problem Sorry, please try again\."/);
    assert.ok(Date.now() - started < 5000, "should not burn the full timeout");
  });

  it("still waits normally when no error dialog is up", async () => {
    const r = await run(driverShowing("Rewards"),
      { type: "waitForText", value: "nope", timeout: 1200 });
    assert.equal(r.status, "failed");
    assert.match(r.error, /waited for "nope" to appear, but it never did/);
  });

  it("lets a flow wait for the error dialog on purpose", async () => {
    const r = await run(driverShowing("Sorry, please try again."),
      { type: "waitForText", value: "please try again", timeout: 2000 });
    assert.equal(r.status, "passed");
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runFlow } from "../server/engine.js";

// A node shaped like ui-tree.parseNodes output — enough for findNode/tap.
const clipNode = (i) => ({
  text: "Clip", resourceId: "", contentDesc: "", className: "TextView",
  clickable: false, enabled: true,
  bounds: { x1: 584, y1: 500 + i * 300, x2: 768, y2: 600 + i * 300 },
  center: { x: 676, y: 550 + i * 300 },
  screen: "main",
});

/** Fake device holding `count` "Clip" rows; each tap removes one (like clipping). */
function fakeDriver(count) {
  const taps = [];
  return {
    target: "fake", // skips the NTR start-screen check
    taps,
    async dumpTree() { return Array.from({ length: count }, (_, i) => clipNode(i)); },
    async tap(x, y) { taps.push([x, y]); count = Math.max(0, count - 1); },
    async screenshot() { return Buffer.alloc(0); },
  };
}

const run = (driver, step) =>
  runFlow({ name: "t", resetSession: false, steps: [step] }, driver, { emit() {} });

describe("tapWhilePresent", () => {
  it("taps once per matching element until none are left", async () => {
    const d = fakeDriver(4);
    const r = await run(d, { type: "tapWhilePresent", by: "text", value: "Clip", exact: true, wait: 0 });
    assert.equal(r.status, "passed");
    assert.equal(d.taps.length, 4);
  });

  it("passes without tapping when nothing matches", async () => {
    const d = fakeDriver(0);
    const r = await run(d, { type: "tapWhilePresent", by: "text", value: "Clip", exact: true, wait: 0 });
    assert.equal(r.status, "passed");
    assert.equal(d.taps.length, 0);
  });

  it("stops at the max-taps guard instead of looping forever", async () => {
    const d = fakeDriver(0);
    d.dumpTree = async () => [clipNode(0)]; // a control that never disappears
    const r = await run(d, { type: "tapWhilePresent", by: "text", value: "Clip", exact: true, max: 3, wait: 0 });
    assert.equal(r.status, "passed");
    assert.equal(d.taps.length, 3);
  });
});

describe("tapWhilePresent whileId guard", () => {
  const holder = {
    text: "", resourceId: "pkg:id/list", contentDesc: "", className: "RecyclerView",
    clickable: false, enabled: true,
    bounds: { x1: 0, y1: 0, x2: 800, y2: 1200 }, center: { x: 400, y: 600 }, screen: "main",
  };

  it("stops as soon as the container is gone, even if a match remains", async () => {
    // The list empties after 2 clips and the screen swaps to one that still shows
    // a "Clip" control — the guard must stop the loop instead of tapping it.
    let left = 2;
    const taps = [];
    const driver = {
      target: "fake", taps,
      async dumpTree() {
        return left > 0 ? [holder, clipNode(0)] : [clipNode(0)]; // container gone, label stays
      },
      async tap(x, y) { taps.push([x, y]); left--; },
      async screenshot() { return Buffer.alloc(0); },
    };
    const r = await runFlow(
      { name: "t", resetSession: false, steps: [{ type: "tapWhilePresent", by: "text", value: "Clip", exact: true, wait: 0, whileId: "pkg:id/list" }] },
      driver, { emit() {} }
    );
    assert.equal(r.status, "passed");
    assert.equal(taps.length, 2);
  });
});

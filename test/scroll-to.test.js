import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runFlow } from "../server/engine.js";

const node = (text) => ({
  text, resourceId: "", contentDesc: "", className: "TextView",
  clickable: false, enabled: true,
  bounds: { x1: 600, y1: 1100, x2: 768, y2: 1174 },
  center: { x: 684, y: 1137 },
  screen: "main",
});

/** Fake list where the wanted row only renders after `afterSwipes` swipes. */
function fakeDriver(afterSwipes) {
  let swipes = 0;
  return {
    target: "fake", // skips the NTR start-screen check
    get swipes() { return swipes; },
    async dumpTree() { return swipes >= afterSwipes ? [node("10 PTS.")] : [node("3 LEFT")]; },
    async swipe() { swipes++; },
    async screenshot() { return Buffer.alloc(0); },
  };
}

const run = (driver, step) =>
  runFlow({ name: "t", resetSession: false, steps: [step] }, driver, { emit() {} });

describe("scrollTo", () => {
  it("swipes until the row renders", async () => {
    const d = fakeDriver(2);
    const r = await run(d, { type: "scrollTo", value: "PTS.", wait: 0 });
    assert.equal(r.status, "passed");
    assert.equal(d.swipes, 2);
  });

  it("does not swipe when the row is already on screen", async () => {
    const d = fakeDriver(0);
    const r = await run(d, { type: "scrollTo", value: "PTS.", wait: 0 });
    assert.equal(r.status, "passed");
    assert.equal(d.swipes, 0);
  });

  it("fails after the max-swipes guard", async () => {
    const d = fakeDriver(99);
    const r = await run(d, { type: "scrollTo", value: "PTS.", max: 3, wait: 0 });
    assert.equal(r.status, "failed");
    assert.equal(d.swipes, 3);
    assert.match(r.error, /scrolled 3 time\(s\) looking for/);
  });
});

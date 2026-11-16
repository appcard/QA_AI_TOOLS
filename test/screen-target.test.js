import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runFlow } from "../server/engine.js";

// A screen may name the target it runs on, so one E2E flow can walk the terminal
// and the POS browser in turn. The engine asks ctx.driverFor for each.
function fakeDriver(target, log) {
  const node = {
    text: "Go", resourceId: "", contentDesc: "", className: "Button",
    clickable: true, enabled: true,
    bounds: { x1: 0, y1: 0, x2: 100, y2: 50 }, center: { x: 50, y: 25 }, screen: "main",
  };
  return {
    target,
    async dumpTree() { return [node]; },
    async tap() { log.push(target); },
    async screenshot() { return Buffer.alloc(0); },
  };
}

const flow = {
  name: "e2e", resetSession: false,
  screens: [
    { name: "on terminal", wait: { type: "none" }, steps: [{ type: "tapText", value: "Go", wait: 0 }] },
    { name: "on pos", target: "web", wait: { type: "none" }, steps: [{ type: "tapText", value: "Go", wait: 0 }] },
    { name: "back on terminal", target: "ntr", wait: { type: "none" }, steps: [{ type: "tapText", value: "Go", wait: 0 }] },
  ],
};

describe("per-screen target", () => {
  it("routes each screen's steps to that target's driver", async () => {
    const taps = [];
    const drivers = { ntr: fakeDriver("ntr", taps), web: fakeDriver("web", taps) };
    const r = await runFlow(flow, drivers.ntr, { emit() {}, driverFor: async (t) => drivers[t] });
    assert.equal(r.status, "passed");
    assert.deepEqual(taps, ["ntr", "web", "ntr"]);
  });

  it("stays on the given driver when no ctx.driverFor is available", async () => {
    const taps = [];
    const only = fakeDriver("ntr", taps);
    const r = await runFlow(flow, only, { emit() {} });
    assert.equal(r.status, "passed");
    assert.deepEqual(taps, ["ntr", "ntr", "ntr"]);
  });
});

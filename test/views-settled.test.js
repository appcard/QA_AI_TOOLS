import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { waitForViewsSettled } from "../server/engine.js";

const LOAD = "I Terminal: initializing view, name: AppCard version: 2.0.17 successful with code: 200\n";

// A terminal whose log gains a screen load on the given polls (1-based).
function terminal(loadsOnPolls) {
  let poll = 0;
  let loads = 0;
  return {
    polls: () => poll,
    readAppLog: async () => {
      poll++;
      if (loadsOnPolls.includes(poll)) loads++;
      return LOAD.repeat(loads);
    },
  };
}

const fast = { timeoutMs: 400, quietMs: 30, pollMs: 5 };

describe("waitForViewsSettled", () => {
  it("returns once the app has loaded its screens and gone quiet, after the last of two loads", async () => {
    const t = terminal([2, 4]);
    const lines = [];
    await waitForViewsSettled(t, (m) => lines.push(m), 0, fast);
    assert.deepEqual(lines, ["The app finished loading its screens"]);
    assert.ok(t.polls() > 4);
  });

  it("keeps waiting while no load has happened since the reset, then says so", async () => {
    const lines = [];
    await waitForViewsSettled(terminal([]), (m) => lines.push(m), 0, { ...fast, timeoutMs: 60 });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /still loading its screens/);
  });

  it("does nothing when the log could not be read before the reset", async () => {
    const t = terminal([1]);
    const lines = [];
    await waitForViewsSettled(t, (m) => lines.push(m), null, fast);
    assert.deepEqual(lines, []);
    assert.equal(t.polls(), 0);
  });
});

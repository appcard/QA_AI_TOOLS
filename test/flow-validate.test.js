import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateFlow } from "../server/flow-validate.js";

describe("validateFlow", () => {
  it("accepts a minimal valid flow", () => {
    const r = validateFlow({
      name: "t",
      appId: "com.appcard.androidterminal",
      steps: [{ type: "tapText", value: "OK" }],
    });
    assert.equal(r.ok, true);
  });

  it("rejects unknown step types", () => {
    const r = validateFlow({
      name: "t",
      steps: [{ type: "hackThePlanet", value: "x" }],
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /unknown step type/.test(e)));
  });
});

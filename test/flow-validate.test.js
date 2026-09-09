import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateFlow, validateScreen } from "../server/flow-validate.js";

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


describe("validateScreen", () => {
  it("accepts a screen with id match", () => {
    const r = validateScreen({
      name: "Keypad",
      match: [{ by: "id", value: "view_welcome_keypad" }],
    });
    assert.equal(r.ok, true);
  });

  it("rejects bad match.by", () => {
    const r = validateScreen({
      name: "X",
      match: [{ by: "xpath", value: "//foo" }],
    });
    assert.equal(r.ok, false);
  });

  it("rejects empty name", () => {
    const r = validateScreen({ name: "  ", match: [] });
    assert.equal(r.ok, false);
  });
});

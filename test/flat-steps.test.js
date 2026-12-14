import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withFlatSteps } from "../server/flows-store.js";

describe("withFlatSteps", () => {
  it("rebuilds a stale flat list from the screens", () => {
    const flow = withFlatSteps({
      name: "F",
      screens: [
        { name: "Keypad", steps: [{ type: "tapText", value: "OK" }] },
        { name: "POS", includeFlow: "encor-v14", steps: [] },
        { name: "Popup", steps: [{ type: "tapId", value: "info" }, { type: "tapText", value: "Close" }] },
      ],
      steps: [{ type: "tapText", value: "OK", screen: "Keypad" }], // what the file said before a hand edit
    });
    assert.deepEqual(flow.steps, [
      { type: "tapText", value: "OK", screen: "Keypad" },
      { type: "tapId", value: "info", screen: "Popup" },
      { type: "tapText", value: "Close", screen: "Popup" },
    ]);
  });

  it("keeps the flat list of a flow written before screens", () => {
    const steps = [{ type: "tapText", value: "OK" }];
    assert.deepEqual(withFlatSteps({ name: "Old", steps }).steps, steps);
    assert.deepEqual(withFlatSteps({ name: "Empty" }).steps, []);
  });
});

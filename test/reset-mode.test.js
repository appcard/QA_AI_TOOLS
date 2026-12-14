import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetModeFor } from "../server/engine.js";

const ntr = { clearData: async () => {} };
const web = {}; // can't wipe storage

describe("resetModeFor", () => {
  it("restarts by default, keeping the app's data", () => {
    assert.equal(resetModeFor({}, {}, ntr), "restart");
    assert.equal(resetModeFor({ resetSession: true }, {}, ntr), "restart");
  });

  it("wipes when the run's setting says clear", () => {
    assert.equal(resetModeFor({}, { resetMode: "clear" }, ntr), "clear");
  });

  it("lets the flow's own choice win over the setting", () => {
    assert.equal(resetModeFor({ resetSession: "restart" }, { resetMode: "clear" }, ntr), "restart");
    assert.equal(resetModeFor({ resetSession: "clear" }, { resetMode: "restart" }, ntr), "clear");
  });

  it("restarts a target that can't wipe storage, whatever was asked", () => {
    assert.equal(resetModeFor({ resetSession: "clear" }, {}, web), "restart");
  });
});

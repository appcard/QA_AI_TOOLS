import test from "node:test";
import assert from "node:assert/strict";
import { parseSettings } from "../server/settings-store.js";

// A PowerShell edit of settings.json (Out-File / Set-Content) prepends a UTF-8
// BOM, which JSON.parse rejects - and the whole file was being dropped on the
// floor, taking the login phone and the SMTP URL with it.
test("a BOM-prefixed settings file still parses", () => {
  const json = JSON.stringify({ loginPhone: "4132300001" }, null, 2);
  assert.deepEqual(parseSettings("﻿" + json), { loginPhone: "4132300001" });
  assert.deepEqual(parseSettings(json), { loginPhone: "4132300001" });
});

test("genuinely broken content falls back to defaults, not a throw", () => {
  assert.deepEqual(parseSettings("{nope"), {});
  assert.deepEqual(parseSettings("[1,2]"), {}); // array is not a settings object
});

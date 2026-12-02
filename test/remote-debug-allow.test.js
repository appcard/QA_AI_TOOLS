import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findAllowButtonRef } from "../server/web-driver.js";

// Shape of `osascript -s s` output for `entire contents of every window`.
const SE = ' of application "System Events"';
const DIALOG = 'group 3 of group 1 of window "Run - Google Chrome Beta" of application process "Google Chrome Beta"';

describe("findAllowButtonRef", () => {
  it("picks the Allow button of Chrome's remote-debugging prompt", () => {
    const listing = [
      `button "Reload" of toolbar 1 of group 1 of window "Run"${SE}`,
      `static text "Allow remote debugging?" of ${DIALOG}${SE}`,
      `button "Turn off in settings" of ${DIALOG}${SE}`,
      `button "Cancel" of ${DIALOG}${SE}`,
      `button "Allow" of ${DIALOG}${SE}`,
    ].join(", ");
    assert.equal(findAllowButtonRef(listing), `button "Allow" of ${DIALOG}${SE}`);
  });

  it("ignores an Allow button with no Cancel / Turn off beside it", () => {
    const listing = [
      `button "Allow" of group 2 of window "Site permissions"${SE}`,
      `button "Cancel" of group 9 of window "Other"${SE}`,
    ].join(", ");
    assert.equal(findAllowButtonRef(listing), null);
  });

  it("returns null for an empty listing", () => {
    assert.equal(findAllowButtonRef(""), null);
  });
});

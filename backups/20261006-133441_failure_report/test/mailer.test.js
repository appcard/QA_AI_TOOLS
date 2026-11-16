import test from "node:test";
import assert from "node:assert/strict";
import { renderRunEmail } from "../server/mailer.js";

const run = {
  id: "run-7", status: "failed", target: "ntr", deviceSerial: "ABC123",
  startedAt: "2026-10-01T10:00:00.000Z",
  items: [
    { flowId: "a", name: "Enroll", status: "passed", durationMs: 65000, vars: { phone: "5550001" } },
    { flowId: "b", name: "Login", status: "failed", durationMs: 2000, error: "Timed out waiting for text \"Welcome\"" },
  ],
  events: [
    { event: "step-start", data: { itemIndex: 1, index: 0, step: { type: "tapText" } } },
    { event: "log", data: { itemIndex: 1, message: 'Tap text="Start"' } },
    { event: "step-end", data: { itemIndex: 1, status: "failed", error: "Timed out" } },
    { event: "log", data: { itemIndex: 0, message: "other test's line" } },
  ],
};

test("subject carries the verdict, the score and what broke", () => {
  const { subject } = renderRunEmail(run);
  assert.match(subject, /FAILED/);
  assert.match(subject, /1\/2 passed/);
  assert.match(subject, /Login/); // the failing test is named up front
});

test("plain-text alternative stands on its own", () => {
  const { text } = renderRunEmail(run);
  assert.match(text, /FAILURES:/);
  assert.match(text, /Login: Timed out waiting/);
  assert.match(text, /\[PASSED \] Enroll/);
});

test("an over-long log is trimmed from the front, keeping the failure at the end", () => {
  const events = [];
  for (let i = 0; i < 400; i++) events.push({ event: "log", data: { itemIndex: 0, message: `line ${i}` } });
  const { html } = renderRunEmail({ id: "r", status: "failed", items: [{ name: "Long", status: "failed", error: "nope" }], events });
  assert.match(html, /earlier line\(s\) not shown/);
  assert.ok(html.includes("line 399"), "the tail must survive");
  assert.ok(!html.includes("line 0"), "the head is what gets dropped");
});

test("body lists the failure reason and that test's own steps only", () => {
  const { html } = renderRunEmail(run);
  assert.match(html, /Timed out waiting for text/);
  assert.match(html, /1\. tapText/);
  // Each test's lines stay under its own heading: item 0's log precedes item 1's.
  assert.ok(html.indexOf("other test's line") < html.indexOf("Tap text="),
    "lines must be grouped under the item that produced them");
  assert.match(html, /phone<\/b> 5550001/); // the run's variables ride along, as chips
  // User text is escaped, never injected as markup.
  assert.ok(!renderRunEmail({ ...run, items: [{ name: "<img src=x>", status: "failed" }] }).html.includes("<img src=x>"));
});

test("tests in a batch are numbered, and a failure keeps its batch number", () => {
  const batch = {
    id: "r", status: "failed",
    items: [
      { flowId: "a", name: "First", status: "passed", durationMs: 1000 },
      { flowId: "b", name: "Second", status: "passed", durationMs: 1000 },
      { flowId: "c", name: "Third", status: "failed", durationMs: 1000, error: "boom" },
    ],
    events: [],
  };
  const { html, text } = renderRunEmail(batch);
  assert.match(text, /^ {3}3\. \[FAILED/m);
  assert.match(text, /#3 Third: boom/);        // the failures list agrees with the results list
  assert.match(html, />3\/3<\/span>/);          // step detail says which of how many
  // A single-test run is not numbered — there is nothing to tell apart.
  const solo = renderRunEmail({ ...batch, items: [batch.items[2]] });
  assert.ok(!solo.html.includes("1/1<"));
  assert.match(solo.text, /^ {3}1\. \[FAILED/m);
});

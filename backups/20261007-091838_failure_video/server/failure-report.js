// Per-test failure report: what broke, where, expected vs actual, and the evidence.
// Built once when a test fails (engine.js emits a "failure" event) and written next
// to its screenshot in runs/<runId>/artifacts/<NN>-<test>/ as report.json + report.txt,
// so a failure can be read without opening the UI or the mail.
import fs from "node:fs/promises";
import path from "node:path";

export const slug = (s) =>
  String(s || "test").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "test";

// Where one test's artifacts live, relative to the run folder.
export const artifactRel = (index, name) => `artifacts/${String(index + 1).padStart(2, "0")}-${slug(name)}`;

const sel = (s) => `${s.by || "text"}${s.exact ? " = " : " ~ "}"${s.value}"`;

// What the step was supposed to achieve, in words — the "expected" half.
export function expectedFor(step = {}) {
  const t = step.type;
  if (step.expectScreen && !t) return `screen "${step.expectScreen}" shown`;
  switch (t) {
    case "tapText": return `element text ~ "${step.value}" on screen, then tap it`;
    case "tapId": return `element id ~ "${step.value}" on screen, then tap it`;
    case "tapDesc": return `element desc ~ "${step.value}" on screen, then tap it`;
    case "waitForText": case "waitForId": case "waitForDesc":
      return `${t.slice(7).toLowerCase()} ~ "${step.value}" appears within ${step.timeout ?? 10000} ms`;
    case "waitForScreen": return step.screenDef ? `screen "${step.screenDef}" loads` : "next screen loads";
    case "waitForUrl": return `URL ${step.absent ? "leaves" : "contains"} "${step.value}"`;
    case "assertVisible": return `${sel(step)} is visible`;
    case "assertNotVisible": return `${sel(step)} is NOT visible`;
    case "assertMatches": return `${step.by || "id"}="${step.value}" text matches /${step.pattern}/`;
    case "enterNumber": return `keypad digits for ${step.value} on screen`;
    case "launchApp": return `app ${step.appId || ""} launches`;
    case "finalAssertion": return `flow ends on screen "${step.expectScreen}"`;
    default: return t ? `${t} succeeds` : "step succeeds";
  }
}

// What actually happened — the error, re-phrased where the engine's message has a
// known shape, so the mail reads "not on screen" instead of a raw exception.
export function actualFor(error = "") {
  const e = String(error);
  let m;
  if ((m = /No element found where (\w+) [=~] "(.*)"/.exec(e))) return `no element with ${m[1]} "${m[2]}" on screen`;
  if ((m = /Expected screen "(.*)" — missing: (.*)/.exec(e))) return `screen "${m[1]}" not shown — missing ${m[2]}`;
  if ((m = /App error dialog: "(.*?)"/.exec(e))) return `app showed an error dialog: "${m[1]}"`;
  if (/^Timed out/.test(e)) return e.replace(/^Timed out waiting for/, "never appeared:");
  return e || "(no reason recorded)";
}

// Last N log lines of one test, from the run's event stream (same lines as the UI).
export function logExcerpt(run, itemIndex, max = 25) {
  const out = [];
  for (const ev of run.events || []) {
    const d = ev.data || {};
    if (d.itemIndex !== itemIndex) continue;
    if (ev.event === "step-start") out.push(`> ${(d.index ?? 0) + 1}. ${d.step?.type || "step"}${d.step?.value ? ` "${d.step.value}"` : ""}`);
    else if (ev.event === "log") out.push(`    ${d.message}`);
    else if (ev.event === "step-end" && d.status === "failed") out.push(`    ✗ ${d.error}`);
  }
  return out.slice(-max);
}

export function buildFailure(run, idx, f) {
  const item = run.items[idx] || {};
  return {
    test: item.name || item.flowId,
    flowId: item.flowId,
    index: idx,
    step: f.stepNumber != null ? f.stepNumber : null,
    stepType: f.step?.type || f.stepType || null,
    stepValue: f.step?.value ?? null,
    screen: f.step?.screen || null,
    expected: expectedFor(f.step || { type: f.stepType, expectScreen: f.expectScreen }),
    actual: actualFor(f.error),
    error: f.error,
    stack: f.stack ? String(f.stack).split("\n").slice(0, 8).join("\n") : null,
    log: logExcerpt(run, idx),
    screenshot: f.screenshot || null, // path relative to the run folder
    video: f.video || null,
    artifactDir: f.artifactDir,
    at: new Date().toISOString(),
  };
}

export async function writeFailureReport(runDir, failure) {
  const dir = path.join(runDir, failure.artifactDir);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "report.json"), JSON.stringify(failure, null, 2));
  const txt = [
    `TEST      ${failure.test}`,
    `FAILED AT step ${failure.step ?? "?"}${failure.stepType ? ` (${failure.stepType})` : ""}${failure.screen ? ` on screen "${failure.screen}"` : ""}`,
    `EXPECTED  ${failure.expected}`,
    `ACTUAL    ${failure.actual}`,
    `ERROR     ${failure.error}`,
    failure.screenshot ? `SCREENSHOT ${failure.screenshot}` : null,
    failure.stack ? `\nSTACK\n${failure.stack}` : null,
    `\nLAST LOG LINES\n${failure.log.join("\n")}`,
  ].filter(Boolean).join("\n");
  await fs.writeFile(path.join(dir, "report.txt"), txt);
}

// Per-test failure report: what broke, where, expected vs actual, and the evidence.
// Built once when a test fails (engine.js emits a "failure" event) and written next
// to its screenshot in runs/<runId>/artifacts/<NN>-<test>/ as report.json + report.txt,
// so a failure can be read without opening the UI or the mail.
import fs from "node:fs/promises";
import path from "node:path";
import { stepSentence, humanize } from "../public/step-sentence.js";

export const slug = (s) =>
  String(s || "test").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "test";

// Where one test's artifacts live, relative to the run folder.
export const artifactRel = (index, name) => `artifacts/${String(index + 1).padStart(2, "0")}-${slug(name)}`;

// What the step was supposed to achieve, in the same words the editor and the run
// log use for it (public/step-sentence.js) rather than a second dialect of its own.
export function expectedFor(step = {}) {
  if (step.expectScreen && !step.type) return `the "${step.expectScreen}" screen is shown`;
  if (step.type === "waitForScreen") return `the "${step.screenDef || "next"}" screen loads`;
  if (step.type === "finalAssertion") return `the flow ends on the "${step.expectScreen}" screen`;
  if (step.type === "waitForUrl") return `the page's URL ${step.absent ? "no longer contains" : "contains"} "${step.value}"`;
  const said = stepSentence(step);
  // A wait already says how long it may take; spell the limit out for the rest.
  const t = step.timeout;
  return t && /^Wait for/.test(said) ? `${said} (within ${t / 1000} sec)` : said;
}

// What actually happened, as a sentence. The raw engine text is kept in the
// report's `error` field, so nothing is lost by phrasing this for a person.
export const actualFor = (error = "") => humanize(error);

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
    videoBytes: f.videoBytes ?? null,
    videoNote: f.video ? null : (f.videoNote || "video missing"),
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
    failure.video ? `VIDEO     ${failure.video}` : `VIDEO     (none) ${failure.videoNote || "video missing"}`,
    failure.stack ? `\nSTACK\n${failure.stack}` : null,
    `\nLAST LOG LINES\n${failure.log.join("\n")}`,
  ].filter(Boolean).join("\n");
  await fs.writeFile(path.join(dir, "report.txt"), txt);
}

// DELIBERATE-FAILURE DEMO — not a flow, never part of a suite (it lives in tools/,
// not flows/, so the Run view can't pick it). Drives the real engine against a fake
// driver with a flow whose 3rd step is meant to fail, then writes everything a real
// failed run writes: artifacts/<NN>-<test>/{failure.png,report.json,report.txt} and
// email-preview.html. Never sends mail (forces Email mode = preview).
//   node tools/failure-report-demo.mjs   -> prints the run folder
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
process.env.NTR_EMAIL_MODE = "preview";
const { runFlow } = await import("../server/engine.js");
const { artifactRel, buildFailure, writeFailureReport } = await import("../server/failure-report.js");
const { deliverRunEmail } = await import("../server/mailer.js");

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const png = await fs.readFile(path.join(ROOT, "test", "fixtures", "sample-failure-screen.png"));
const node = (text) => ({ text, resourceId: "", contentDesc: "", className: "android.widget.TextView", clickable: true, enabled: true, screen: "main", bounds: { x1: 0, y1: 0, x2: 100, y2: 40 }, center: { x: 50, y: 20 } });
const driver = { target: "web", dumpTree: async () => [node("¡Gracias por inscribirse!"), node("Continuar")], screenshot: async () => png, tap: async () => {}, launch: async () => {}, forceStop: async () => {}, currentContext: async () => "demo" };
const flows = [
  { id: "demo-pass", name: "[DEMO] Sample passing test", screens: [{ name: "Confirmation", wait: { type: "none" }, steps: [{ type: "assertVisible", value: "Gracias" }] }] },
  { id: "demo-fail", name: "[DEMO] Deliberately failing test", screens: [{ name: "Confirmation (ES)", wait: { type: "none" }, steps: [
    { type: "assertVisible", value: "Gracias" }, { type: "tapText", value: "Continuar" }, { type: "tapText", value: "Listo" } ] }] },
];
const id = `run-demo-failure-report-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const runDir = path.join(ROOT, "runs", id);
await fs.mkdir(runDir, { recursive: true });
const run = { id, status: "running", target: "demo", startedAt: new Date().toISOString(), items: flows.map((f) => ({ flowId: f.id, name: f.name, status: "pending" })), events: [] };
for (let idx = 0; idx < flows.length; idx++) {
  const it = run.items[idx]; it.startedAt = new Date().toISOString();
  const artifactDir = artifactRel(idx, it.name);
  let failure = null;
  const ctx = { runDir, artifactDir, urlBase: `/runs/${id}`, screens: {}, vars: {}, emit: (event, data) => { if (event === "failure") failure = data; run.events.push({ event, data: { ...data, itemIndex: idx } }); } };
  const r = await runFlow(flows[idx], driver, ctx);
  Object.assign(it, { status: r.status, error: r.error || null, finishedAt: new Date().toISOString() });
  it.durationMs = new Date(it.finishedAt) - new Date(it.startedAt) + 1200;
  if (r.status === "failed") { it.failure = buildFailure(run, idx, { ...(failure || { error: r.error }), artifactDir }); await writeFailureReport(runDir, it.failure); }
}
run.status = run.items.some((i) => i.status === "failed") ? "failed" : "passed";
run.finishedAt = new Date().toISOString();
await fs.writeFile(path.join(runDir, "run.json"), JSON.stringify(run, null, 2));
const out = await deliverRunEmail(run, runDir);
console.log(runDir); console.log(out);

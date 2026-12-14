#!/usr/bin/env node
// Runs flows from the command line through the running server (npm start), the same
// way the web UI does: same device lock, same run history, same screenshots and
// failure reports under runs/<runId>/. Prints each step as it runs and exits 0 when
// every flow passed, 1 when any failed or the run was stopped, 2 on a usage or
// connection error.
//
//   npm run flow -- <flowId> [<flowId> ...] --device <serial>
//        [--var name=value ...] [--version <ntr build>] [--repeat <n>] [--verbose]
//        [--server http://127.0.0.1:4477] [--token <api token>]
//
// --device is needed when more than one terminal is attached. --version is the NTR
// build the run is recorded against; without it the installed versionName is read
// off the terminal. The token defaults to NTR_API_TOKEN.
import { stepSentence, humanize } from "../public/step-sentence.js";

const USAGE = `usage: npm run flow -- <flowId> [<flowId> ...] [--device <serial>] [--var name=value ...]
                     [--version <ntr build>] [--repeat <n>] [--verbose] [--server <url>] [--token <token>]`;

function parseArgs(argv) {
  const out = {
    flowIds: [],
    vars: {},
    server: process.env.NTR_SERVER || `http://127.0.0.1:${process.env.PORT || 4477}`,
    token: process.env.NTR_API_TOKEN || "",
  };
  const value = (i, flag) => {
    if (i >= argv.length || argv[i].startsWith("--")) throw new Error(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--device" || a === "-d") out.device = value(++i, a);
    else if (a === "--version") out.version = value(++i, a);
    else if (a === "--repeat") out.repeat = parseInt(value(++i, a), 10);
    else if (a === "--server") out.server = value(++i, a).replace(/\/+$/, "");
    else if (a === "--token") out.token = value(++i, a);
    else if (a === "--verbose" || a === "-v") out.verbose = true;
    else if (a === "--var") {
      const kv = value(++i, a);
      const eq = kv.indexOf("=");
      if (eq < 1) throw new Error(`--var needs name=value (got "${kv}")`);
      out.vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === "-h" || a === "--help") out.help = true;
    else if (a.startsWith("-")) throw new Error(`unknown option "${a}"`);
    else out.flowIds.push(a);
  }
  return out;
}

function client(server, token) {
  const headers = { "Content-Type": "application/json", ...(token ? { "x-ntr-token": token } : {}) };
  const call = async (method, path, body) => {
    let res;
    try {
      res = await fetch(server + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new Error(`can't reach the NTR Automation server at ${server} (${e.cause?.code || e.message}) — start it with npm start`);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) throw new Error((data && data.error) || `${method} ${path} answered ${res.status}`);
    return data;
  };
  return { get: (p) => call("GET", p), post: (p, b) => call("POST", p, b) };
}

// When no --device is given, use the only attached terminal, or say which there are.
async function pickDevice(api) {
  const devices = (await api.get("/api/devices")).filter((d) => d.state === "device");
  if (devices.length === 1) return devices[0].serial;
  const list = devices.map((d) => `  ${d.serial}${d.name ? `  (${d.name})` : ""}${d.model ? `  ${d.model}` : ""}`).join("\n");
  throw new Error(devices.length ? `more than one terminal is attached — pick one with --device:\n${list}` : "no terminal is attached");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const time = (ts) => new Date(ts).toTimeString().slice(0, 8);

// One readable line per event worth showing; null for the rest. Without --verbose a
// step's own log lines (index >= 0: "Tap id=… @ (x, y)", "Assert ok: …") are left out,
// since the step line already says it; the run's own notes (variables, resets, the
// JBrain link) always show.
function line(ev, items, verbose) {
  const d = ev.data || {};
  const t = time(ev.ts);
  switch (ev.event) {
    case "item-start": return `\n${t} ▶ ${items[d.index]?.name || d.name}`;
    case "step-start":
      if (d.step?.type === "waitForScreen" && !verbose) return null; // synthetic wait the editor adds before a screen
      return `${t}   · ${stepSentence(d.step || {})}${d.step?.screen ? `   [${d.step.screen}]` : ""}`;
    case "step-end": return d.status === "failed" ? `${t}   ✖ ${humanize(d.error || "failed")}` : null;
    case "log":
      if (!d.message || (!verbose && typeof d.index === "number" && d.index >= 0)) return null;
      return `${t}     ${d.message}`;
    case "screenshot": return `${t}     screenshot ${d.name || ""}`.trimEnd();
    case "item-end": return `${t} ${d.status === "passed" ? "✔" : "✖"} ${items[d.index]?.name || ""}: ${d.status}${d.error ? ` — ${humanize(d.error)}` : ""}`;
    case "run-stopping": return `${t} stopping…`;
    case "run-error": return `${t} run error: ${d.error}`;
    default: return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); return 0; }
  if (!args.flowIds.length) throw new Error(`name at least one flow id\n${USAGE}`);
  const api = client(args.server, args.token);

  const flows = await Promise.all(args.flowIds.map((id) => api.get(`/api/flows/${encodeURIComponent(id)}`).catch(() => null)));
  const missing = args.flowIds.filter((_, i) => !flows[i]);
  if (missing.length) throw new Error(`no such flow: ${missing.join(", ")}`);

  // Web-only flows need no terminal. An included flow may drive the terminal, so a
  // flow with includes asks for one too.
  let serial = args.device;
  if (!serial && flows.some((f) => (f.target || "ntr") === "ntr" || (f.screens || []).some((s) => s && (s.target === "ntr" || s.includeFlow)))) {
    serial = await pickDevice(api);
  }

  const { runId } = await api.post("/api/run", {
    serial,
    flowIds: args.flowIds,
    repeat: args.repeat,
    ntrVersion: args.version,
    ntrVersionFromDevice: !args.version,
    vars: args.vars,
  });
  console.log(`run ${runId}${serial ? ` on ${serial}` : ""} — also visible in ${args.server}`);

  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log("\nstopping the run (Ctrl-C again to leave it running)…");
    api.post(`/api/run/${runId}/stop`).catch(() => {});
  });

  let seen = 0;
  for (;;) {
    const run = await api.get(`/api/runs/${runId}`);
    const events = run.events || [];
    for (const ev of events.slice(seen)) {
      const l = line(ev, run.items || [], args.verbose);
      if (l) console.log(l);
    }
    seen = events.length;
    if (run.status !== "running") {
      const items = run.items || [];
      const passed = items.filter((i) => i.status === "passed").length;
      console.log(`\n${run.status}: ${passed}/${items.length} flows passed — evidence in runs/${runId}/`);
      for (const i of items.filter((i) => i.failure?.artifactDir)) console.log(`  ${i.name}: runs/${runId}/${i.failure.artifactDir}/`);
      return items.length && passed === items.length ? 0 : 1;
    }
    await sleep(1000);
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`run-flow: ${e.message}`);
    process.exit(2);
  }
);

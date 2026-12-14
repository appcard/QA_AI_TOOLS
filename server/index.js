import express from "express";
import { WebSocketServer } from "ws";
import http from "node:http";
import fs from "node:fs/promises";
import { openSync, statSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import * as settings from "./settings-store.js"; // must precede ./adb.js — see settings-store.js
import * as adb from "./adb.js";
import { deliverRunEmail } from "./mailer.js";
import { artifactRel, buildFailure, writeFailureReport } from "./failure-report.js";
import { startRecording, stopRecording } from "./video.js";
import { parseNodes, findNode, nodeExists, describeMiniScreen, jbrainState, miniSnapshot, miniSummary } from "./ui-tree.js";
import { readMini } from "./mini-read.js";
import * as store from "./flows-store.js";
import * as screensStore from "./screens-store.js";
import * as pools from "./number-pools.js";
import * as wireless from "./wireless.js";
import * as deviceNames from "./device-names.js";
import * as fake from "./fake-data.js";
import { runFlow, DEFAULT_APP_ID } from "./engine.js";
import { createDriver } from "./driver.js";
import { buildXlsx } from "./xlsx.js";
import { pruneRuns } from "./retention.js";
import { validateFlow, validateScreen } from "./flow-validate.js";
import { generateFlow } from "./ai-author.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const RUNS_DIR = path.join(ROOT, "runs");
// HOST/PORT/adbPath are "restart" settings (see settings-store.js's FIELDS):
// captured once here at module load, so a change from the Settings tab only
// takes effect on the next start (the UI's Restart button covers that).
const PORT = settings.get("port");
// Bind loopback by default so LAN peers cannot drive ADB / replay auth headers.
// Override with HOST=0.0.0.0 only on a trusted network, and set an API token.
const HOST = settings.get("host");
// API token, run-history retention, the run watchdog and the replay host
// allowlist are all "live" settings — read fresh at each point of use below
// (currentApiToken(), the pruneRuns() calls, executeRun()'s watchdog, and
// replayHostAllowed()) so a change from the Settings tab applies immediately,
// no restart needed.
function currentApiToken() {
  return String(settings.get("apiToken") || "");
}

await fs.mkdir(RUNS_DIR, { recursive: true });

const app = express();
app.use(express.json({ limit: "5mb" }));

function extractToken(req) {
  const h = req.headers["x-ntr-token"];
  if (h) return String(h).trim();
  const auth = req.headers.authorization || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1].trim();
  if (req.query && req.query.token) return String(req.query.token).trim();
  return "";
}

// Constant-time compare so a valid token can't be inferred from response timing.
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireToken(req, res, next) {
  const token = currentApiToken();
  if (!token) return next();
  if (safeEqual(extractToken(req), token)) return next();
  return res.status(401).json({ error: "unauthorized — set X-NTR-Token or Authorization: Bearer" });
}

app.use("/api", requireToken);

app.use(express.static(PUBLIC));
// /runs and /screen-shots can contain phone numbers and session state captured
// during a run — gate them behind the same token as /api instead of serving
// them to anyone who can reach the port (review 2026-09-09).
app.use("/runs", requireToken, express.static(RUNS_DIR));
app.use("/screen-shots", requireToken, express.static(screensStore.IMAGES_DIR));

// ---- WebSocket broadcast ----
const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: "/ws",
  verifyClient(info) {
    const token = currentApiToken();
    if (!token) return true;
    try {
      const url = new URL(info.req.url || "", "http://localhost");
      const q = url.searchParams.get("token") || "";
      const h = info.req.headers["x-ntr-token"] || "";
      return safeEqual(q, token) || safeEqual(h, token);
    } catch {
      return false;
    }
  },
});
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

// ---- In-memory run registry (also persisted per-run) ----
const runs = new Map(); // runId -> {id, status, deviceSerial, items, events[], startedAt, finishedAt}
// runId -> the web driver a running run has open, so the Run view's monitors can
// show the browser (Teleport / Guacamole / POS) beside the terminal. Kept off the
// run object itself: that one is JSON-serialized into run.json.
const liveWebDrivers = new Map();
let runCounter = 0;
function nextRunId() {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `run-${ts}-${++runCounter}`;
}

// Restore persisted runs so history survives a server restart. Each finished run
// wrote a run.json (see executeRun); we read them back into the in-memory registry.
async function loadRuns() {
  let entries;
  try {
    entries = await fs.readdir(RUNS_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const raw = await fs.readFile(path.join(RUNS_DIR, e.name, "run.json"), "utf8");
      const run = JSON.parse(raw);
      if (!run || !run.id) continue;
      // A run still marked "running" means the server died mid-flight; it can't
      // resume, so surface it as interrupted (and free it for deletion).
      if (run.status === "running") {
        run.status = "error";
        run.finishedAt ||= new Date().toISOString();
      }
      run.cancelRequested = false;
      runs.set(run.id, run);
    } catch {
      /* skip unreadable/partial run dirs */
    }
  }
  // Keep the counter ahead of restored ids so new run ids stay unique per second.
  runCounter = runs.size;
}
await loadRuns();
{
  const protect = new Set([...runs.values()].filter((r) => r.status === "running").map((r) => r.id));
  const pruned = await pruneRuns(RUNS_DIR, { keepMax: settings.get("runsKeepMax"), protect });
  if (pruned.removed) {
    console.log(`  pruned ${pruned.removed} old run folder(s) (keeping ${settings.get("runsKeepMax")})`);
    for (const [id, r] of [...runs.entries()]) {
      if (r.status === "running") continue;
      try { await fs.stat(path.join(RUNS_DIR, id)); } catch { runs.delete(id); }
    }
  }
}

// ---------- Settings ----------
// Backs the Settings tab: server/ops knobs that used to be env-var-only. See
// server/settings-store.js for precedence rules (OS env > settings.json >
// default) and which fields apply live vs. need a restart.
app.get("/api/settings", async (_req, res) => {
  try {
    res.json(await settings.describe());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Body: { [key]: value|null }. A field currently locked by an OS env var, or
// an out-of-range value, fails the whole patch with a 400 (nothing partially
// applied) so the UI can show one clear error rather than a half-saved form.
app.post("/api/settings", async (req, res) => {
  try {
    res.json(await settings.update(req.body || {}));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
});

// Prove the mail settings work without waiting out a real run: re-sends the most
// recent finished run (or a stand-in, on a fresh install with no history).
app.post("/api/settings/email-test", async (_req, res) => {
  const last = [...runs.values()]
    .filter((r) => r.status !== "running")
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0];
  const sample = last || {
    id: "email-test", status: "passed", target: "ntr",
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    items: [{ flowId: "sample", name: "Mail settings test", status: "passed", durationMs: 1000 }],
    events: [],
  };
  try {
    const r = await deliverRunEmail(sample, path.join(RUNS_DIR, sample.id));
    if (r.mode === "preview") return res.json({ ok: true, preview: true, file: r.previewFile, run: sample.id });
    if (!r.sent) return res.status(400).json({ error: "Set both the SMTP URL and Email to in Settings first" });
    res.json({ ok: true, to: settings.get("emailTo"), run: sample.id });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ---------- Device endpoints ----------
app.get("/api/devices", async (_req, res) => {
  try {
    res.json(await deviceNames.decorate(await adb.listDevices()));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Device names ----------
// Names are per physical unit, so one survives the same terminal being attached by
// cable one day and over Wi-Fi the next.
app.get("/api/device-names", async (_req, res) => {
  try {
    res.json(await deviceNames.list());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Body: { serial, name } — the serial is resolved to the unit's hardware id.
// An empty name clears it.
app.post("/api/device-name", async (req, res) => {
  const { serial, name } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    const dev = (await adb.listDevices()).find((d) => d.serial === serial);
    if (!dev) return res.status(404).json({ error: `device ${serial} is not attached` });
    const entry = await deviceNames.setName(deviceNames.keyFor(dev), name, { serial, model: dev.model });
    res.json({ ok: true, name: entry ? entry.name : null, deviceId: deviceNames.keyFor(dev) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Wireless devices (adb over TCP/IP) ----------
// Lets a terminal be driven with no USB cable: pair it once while it is plugged
// in, and from then on it is attached over the network as "<ip>:<port>" — an
// ordinary serial to every other endpoint here.
app.get("/api/wireless", async (_req, res) => {
  try {
    const known = await wireless.list();
    for (const d of known) d.name = await deviceNames.nameForSerial(d.serial);
    res.json({ port: adb.DEFAULT_TCPIP_PORT, devices: known });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Sweep this PC's own subnet for terminals already listening on the adb port —
// the way in for a unit that can no longer be reached with a cable.
app.get("/api/wireless/scan", async (req, res) => {
  try {
    const found = await wireless.scan({ port: Number(req.query.port) || adb.DEFAULT_TCPIP_PORT });
    for (const d of found) d.name = await deviceNames.nameForSerial(d.serial);
    res.json({ port: Number(req.query.port) || adb.DEFAULT_TCPIP_PORT, devices: found });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pair the currently-attached (USB) device: switch its adbd to TCP, connect, remember.
// An optional name is applied to the unit itself, so it carries over to the new link.
app.post("/api/wireless/pair", async (req, res) => {
  const { serial, port, name } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    const paired = await wireless.pair(serial, Number(port) || adb.DEFAULT_TCPIP_PORT);
    res.json({ ...paired, name: await nameDevice(paired.serial, name) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Apply a name to whichever unit is attached as `serial`. Returns the stored name
// (or the existing one when no new name was supplied). Best-effort: naming must
// never fail a connection that already succeeded.
async function nameDevice(serial, name) {
  try {
    if (name == null || !String(name).trim()) return await deviceNames.nameForSerial(serial);
    const dev = (await adb.listDevices()).find((d) => d.serial === serial);
    if (!dev) return null;
    const entry = await deviceNames.setName(deviceNames.keyFor(dev), name, { serial, model: dev.model });
    return entry ? entry.name : null;
  } catch {
    return null;
  }
}

// Connect to a terminal by address — for a unit that was already put in TCP mode
// (or that persists the port across reboots) and just needs attaching here.
app.post("/api/wireless/connect", async (req, res) => {
  const { host, port, name } = req.body || {};
  const addr = String(host || "").trim();
  if (!addr) return res.status(400).json({ error: "host (IP address) is required" });
  // Accept a pasted "1.2.3.4:5555" as well as a bare address.
  const m = addr.match(/^(.+?):(\d+)$/);
  const ip = m ? m[1] : addr;
  const tcpPort = Number(m ? m[2] : port) || adb.DEFAULT_TCPIP_PORT;
  try {
    const serial = await adb.connect(ip, tcpPort);
    const model = (await adb.listDevices()).find((d) => d.serial === serial)?.model || null;
    await wireless.remember(ip, tcpPort, { model });
    res.json({ serial, ip, port: tcpPort, model, name: await nameDevice(serial, name) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Detach. `forget` also removes it from the remembered list, so the reconnect
// loop stops pulling it back in.
app.post("/api/wireless/disconnect", async (req, res) => {
  const { serial, forget } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    await adb.disconnect(serial);
    if (forget) await wireless.forget(serial);
    res.json({ ok: true, forgotten: !!forget });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/screen", async (req, res) => {
  try {
    const png = await adb.inBackground(() => adb.screencap(req.query.serial));
    res.set("Content-Type", "image/png").set("Cache-Control", "no-store").send(png);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/elements", async (req, res) => {
  try {
    const xml = await adb.uiDumpXml(req.query.serial);
    // Only return elements with meaningful selectors to keep the picker usable.
    const nodes = parseNodes(xml).filter(
      (n) => n.text || n.resourceId || n.contentDesc || n.clickable
    );
    res.json(nodes);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Forward a tap to the device — used by the inspector's live-tap mode so the
// device navigates as the user builds the flow.
app.post("/api/tap", async (req, res) => {
  const { serial, x, y } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  if (typeof x !== "number" || typeof y !== "number")
    return res.status(400).json({ error: "x and y (numbers) are required" });
  try {
    await adb.inputTap(serial, x, y);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Live logcat stream ----------
// One active logcat stream at a time (the UI streams the currently-selected
// device). Lines are batched and pushed over the same WebSocket used for run
// events, tagged type:"logcat" so the client can distinguish them from run
// events. Starting a new stream replaces any existing one.
let logcat = null; // { serial, pkg, pids:Set, proc, buffer, timer, pidTimer, carry, lastMatched }

function flushLogcat() {
  if (!logcat || !logcat.buffer.length) return;
  const lines = logcat.buffer;
  logcat.buffer = [];
  broadcast({ type: "logcat", serial: logcat.serial, lines });
}

function logcatStatus() {
  return {
    type: "logcat-status",
    streaming: !!logcat,
    serial: logcat ? logcat.serial : null,
    pkg: logcat ? logcat.pkg : null,
    pids: logcat ? [...logcat.pids] : [],
  };
}

function stopLogcat() {
  if (!logcat) return;
  const { proc, timer, pidTimer, retryTimer, serial } = logcat;
  clearInterval(timer);
  clearInterval(pidTimer);
  clearTimeout(retryTimer); // a pending respawn would otherwise resurrect the stream
  logcat = null; // clear first so the process' close handler doesn't recurse
  try { proc && proc.kill(); } catch { /* already gone */ }
  broadcast({ ...logcatStatus(), serial });
}

// Parse pid + priority level out of a threadtime line:
//   MM-DD HH:MM:SS.mmm  PID  TID L TAG: message
// Continuation lines (embedded newlines in one message, e.g. a Java stack trace)
// carry no prefix, so they match nothing and get pid/level null.
const LOGCAT_LINE_RE = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+([VDIWEF])\s/;

// Re-resolve the package's pids so the filter follows the app across restarts
// (the terminal app gets force-stopped/relaunched constantly during runs).
async function refreshLogcatPids() {
  if (!logcat || !logcat.pkg) return;
  const target = logcat;
  let pids = [];
  try { pids = await adb.pidsForPackage(target.serial, target.pkg); } catch { return; }
  if (logcat !== target) return; // stream was replaced while we were resolving
  const next = new Set(pids);
  const changed = next.size !== target.pids.size || [...next].some((p) => !target.pids.has(p));
  target.pids = next;
  if (changed) broadcast(logcatStatus()); // lets the UI show "waiting for app" vs "pid 1234"
}

// ---------- Mini-LCD watcher ----------
// The second screen is a vendor panel, not an Android display: nothing about it
// reaches logcat, and adb cannot screenshot it. Its content *is* an ordinary view
// subtree in the app's window though, so polling the UI tree is the only way to
// see it change while nobody is running a flow. During a run the engine reports
// the same transitions off the trees it already dumps, so the poll stands down —
// two uiautomator dumps at once fail on these terminals.
const MINI_POLL_MS = 3000;
let miniWatch = null; // { serial, timer, sig, busy }

const runInProgress = () => [...runs.values()].some((r) => r.status === "running");

function stopMiniWatch() {
  if (!miniWatch) return;
  clearInterval(miniWatch.timer);
  miniWatch = null;
}

async function pollMiniScreen() {
  const w = miniWatch;
  if (!w || w.busy || runInProgress()) return;
  w.busy = true;
  try {
    const xml = await adb.uiDumpXml(w.serial);
    if (miniWatch !== w) return; // watcher was replaced while dumping
    const mini = describeMiniScreen(parseNodes(xml));
    if (!mini) { w.sig = null; return; }
    // Compare the line the UI will show, so a change too small to be visible in it
    // doesn't produce a second, identical-looking entry.
    const detail = miniSummary(mini);
    const line = `${mini.view}|${detail}`;
    if (line === w.sig) return;
    const first = w.sig === undefined;
    w.sig = line;
    // The first poll describes the panel as it already is; that is a state, not a
    // change, and saying "changed" for it would be a small lie in the timeline.
    broadcast({ type: "mini-screen", serial: w.serial, initial: first, view: mini.view, detail });
  } catch {
    /* a failed dump just means no update this tick */
  } finally {
    if (miniWatch === w) w.busy = false;
  }
}

function startMiniWatch(serial) {
  stopMiniWatch();
  miniWatch = { serial, timer: null, sig: undefined, busy: false };
  miniWatch.timer = setInterval(pollMiniScreen, MINI_POLL_MS);
  pollMiniScreen();
}

app.post("/api/mini-screen/watch", (req, res) => {
  const { serial, on } = req.body || {};
  if (on === false) { stopMiniWatch(); return res.json({ ok: true, watching: false }); }
  if (!serial) return res.status(400).json({ error: "serial is required" });
  startMiniWatch(serial);
  res.json({ ok: true, watching: true, serial });
});

// One-shot read, for "what is on the mini panel right now?".
app.get("/api/mini-screen", async (req, res) => {
  const { serial } = req.query;
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    const mini = describeMiniScreen(parseNodes(await adb.uiDumpXml(serial)));
    res.json(mini || { view: null, texts: [], signature: null });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Just the mini panel's subtree, for the live mirror's idle polling: the main half
// comes off screencap, and this is the only way to refresh the other one when no run
// is dumping trees. Dumps are queued per device (see adb.uiDumpXml), so this cannot
// collide with a flow's own dump.
app.get("/api/mini", async (req, res) => {
  const { serial } = req.query;
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    const { mini, note } = await adb.inBackground(async () => readMini(parseNodes(await adb.uiDumpXml(serial)), serial));
    res.set("Cache-Control", "no-store").json({ mini, miniNote: note });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Both screens in one capture, for the topbar's screenshot button. The main LCD
// comes off screencap; the mini panel cannot be captured at all (see above), so
// its view subtree is returned with bounds and the client draws it. One dump
// serves both, so the two halves are of the same moment.
app.get("/api/screenshot", async (req, res) => {
  const { serial } = req.query;
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    // Sequentially: a screencap and a uiautomator dump at once is exactly the
    // kind of overlap these terminals fail on.
    const png = await adb.screencap(serial);
    const { mini, note } = await readMini(parseNodes(await adb.uiDumpXml(serial)), serial);
    res.set("Cache-Control", "no-store").json({
      serial,
      takenAt: new Date().toISOString(),
      main: "data:image/png;base64," + png.toString("base64"),
      miniNote: note,
      mini,
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

async function startLogcat(serial, pkg) {
  stopLogcat();
  // The stock 256 KiB buffer is evicted within minutes by other apps' noise, so a
  // dump taken after a flow finds none of the terminal's HTTP log. Give it room.
  await adb.setLogBufferSize(serial);
  // Clear the ring buffer first so the stream shows lines from now on rather
  // than dumping the whole (large) historical buffer. Safe across Android 5-12.
  await adb.clearLogcat(serial);
  logcat = { serial, pkg: pkg || null, pids: new Set(), proc: null, buffer: [], timer: null, pidTimer: null, retryTimer: null, carry: "", lastMatched: false };
  const target = logcat;

  // adb-over-wi-fi drops these terminals every few minutes; the child then exits
  // and the Logs tab stays empty for the rest of the session. Reconnect and
  // respawn instead of giving up — stopLogcat() is what actually ends a stream.
  const spawnStream = () => {
    const proc = adb.spawnLogcat(serial);
    target.proc = proc;
    proc.stdout.on("data", (d) => {
      if (logcat !== target) return;
      const text = target.carry + d.toString();
      // adb on Windows turns logcat's CRLF into CR CR LF; the \r* below
      // eats every one of them. A leftover CR breaks any regex ending in "$".
      const parts = text.split(/\r*\n/);
      target.carry = parts.pop(); // keep the trailing partial line for the next chunk
      for (const raw of parts) {
        if (!raw) continue;
        const m = raw.match(LOGCAT_LINE_RE);
        if (target.pkg) {
          // Keep only this package's processes. Prefix-less continuation lines are
          // kept when the line they continue was kept, so stack traces stay whole.
          if (m) target.lastMatched = target.pids.has(m[1]);
          if (!target.lastMatched) continue;
        }
        target.buffer.push({ line: raw, level: m ? m[2] : null });
      }
      // Guard against an unbounded buffer if a very chatty device outruns flushes.
      if (target.buffer.length > 5000) target.buffer.splice(0, target.buffer.length - 5000);
    });
    proc.stderr.on("data", () => { /* adb diagnostics — ignore */ });
    const respawn = () => {
      if (logcat !== target || target.retryTimer) return;
      target.carry = ""; // a half-line from the dead stream would corrupt the next one
      target.retryTimer = setTimeout(async () => {
        target.retryTimer = null;
        if (logcat !== target) return;
        await reattach(serial);
        if (logcat === target) spawnStream();
      }, 2000);
    };
    proc.on("close", respawn);
    proc.on("error", respawn);
  };
  spawnStream();

  logcat.timer = setInterval(flushLogcat, 300);
  if (pkg) {
    await refreshLogcatPids(); // resolve once up front so filtering starts immediately
    if (logcat === target) logcat.pidTimer = setInterval(refreshLogcatPids, 3000);
  }
  broadcast(logcatStatus());
}

// A wireless device that fell off needs an explicit `adb connect` — nothing
// re-attaches it on its own. USB serials have no host:port to dial, so skip them.
async function reattach(serial) {
  const m = /^(.+):(\d+)$/.exec(serial);
  if (!m) return;
  try { await adb.connect(m[1], Number(m[2])); } catch { /* still down — the next retry tries again */ }
}

app.post("/api/logcat/start", async (req, res) => {
  const { serial, pkg } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  const pkgName = typeof pkg === "string" ? pkg.trim() : "";
  if (pkgName && !/^[A-Za-z0-9_.]+$/.test(pkgName))
    return res.status(400).json({ error: "invalid package name" });
  try {
    await startLogcat(serial, pkgName || null);
    res.json({ ok: true, serial, pkg: pkgName || null, pids: logcat ? [...logcat.pids] : [] });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/logcat/stop", (_req, res) => {
  stopLogcat();
  res.json({ ok: true });
});

app.get("/api/logcat/status", (_req, res) => {
  const s = logcatStatus();
  delete s.type;
  res.json(s);
});

// Dump the device's current log buffer (no clearing, no streaming) so the UI can
// backfill history — e.g. parse a login that happened before Start was pressed.
app.get("/api/logcat/dump", async (req, res) => {
  const { serial, pkg } = req.query;
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    const text = await adb.inBackground(() => adb.dumpLogcat(serial));
    // Grow the buffer *after* reading it, so the next dump has history to find:
    // these units ship 256 KiB and a vendor app spams it, which evicts a login's
    // HTTP log within minutes.
    await adb.setLogBufferSize(serial);
    let pids = null;
    if (pkg) {
      const list = await adb.pidsForPackage(serial, pkg);
      pids = new Set(list);
    }
    const lines = [];
    let lastKept = false;
    for (const raw of text.split(/\r*\n/)) { // \r* — see the note in startLogcat
      if (!raw) continue;
      const m = raw.match(LOGCAT_LINE_RE);
      if (pids) {
        if (m) lastKept = pids.has(m[1]);
        if (!lastKept) continue;
      }
      lines.push({ line: raw, level: m ? m[2] : null });
    }
    res.json({ lines, pids: pids ? [...pids] : [] });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Re-issue a request the terminal already made, using the credentials captured
// from its own log, and return the COMPLETE body. Android truncates log messages
// at ~4KB, so large catalogs (rewards ~19KB) can only be read in full this way.
// Deliberately narrow: https only, and only auth/content headers are forwarded.
// The character terminal builds from 0.15 print in place of a credential.
const MASK_CHAR = "█";
const REPLAY_HEADER_OK = /^(x-authorization-appcard|appcard-[\w-]+|authorization|accept|content-type|user-agent)$/i;

// This endpoint forwards real, captured AppCard Authorization/AppCard-* headers
// to whatever URL it's given. https-only isn't enough on its own — without a
// host check, a caller with any real credentials in hand could point `url` at a
// server they control and have this endpoint exfiltrate them there. Restrict
// replay targets to AppCard's own infrastructure; NTR_REPLAY_HOST_SUFFIX (comma
// separated) extends the list for staging/other environments if needed.
function replayHostAllowed(hostname) {
  const suffixes = String(settings.get("replayHostSuffix") || "appcard.com")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const h = String(hostname || "").toLowerCase();
  return suffixes.some((suf) => h === suf || h.endsWith("." + suf));
}

app.post("/api/http-replay", async (req, res) => {
  const { url, headers } = req.body || {};
  if (!url) return res.status(400).json({ error: "url is required" });
  let target;
  try {
    target = new URL(url);
  } catch {
    return res.status(400).json({ error: "invalid url" });
  }
  if (target.protocol !== "https:")
    return res.status(400).json({ error: "only https URLs may be replayed" });
  if (!replayHostAllowed(target.hostname))
    return res.status(400).json({
      error: `refusing to replay credentials to "${target.hostname}" — set NTR_REPLAY_HOST_SUFFIX to allow it`,
    });

  const fwd = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (REPLAY_HEADER_OK.test(k) && typeof v === "string") fwd[k] = v;
  }

  // Terminal builds from 0.15 print their auth headers as block characters
  // instead of the token, so a request captured from the log carries nothing
  // usable - and fetch() rejects a non-Latin-1 header value outright. Swap in
  // the credentials from Settings whenever what arrived is masked or absent.
  const missing = [];
  for (const [header, setting] of [["X-Authorization-AppCard", "appcardAuth"],
                                   ["AppCard-Partner-API-key", "appcardPartnerKey"]]) {
    const at = Object.keys(fwd).find((k) => k.toLowerCase() === header.toLowerCase());
    if (at && !fwd[at].includes(MASK_CHAR)) continue; // the log carried the real thing
    const configured = settings.get(setting);
    if (at) delete fwd[at];
    if (configured) fwd[header] = configured;
    else missing.push(header);
  }
  if (missing.length)
    return res.status(400).json({
      error: `this terminal build masks ${missing.join(" and ")} in its log — ` +
             "set the credentials under Settings → Terminal API to re-fetch payloads in full",
    });

  // GET only: replaying a POST could re-run a state-changing call (end a session,
  // reject a coupon). Reads are safe to repeat; writes are not.
  console.log(`  [replay] GET ${target.pathname}`);
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20000);
    const r = await fetch(target.href, { method: "GET", headers: fwd, signal: ac.signal });
    clearTimeout(timer);
    const body = await r.text();
    res.json({ status: r.status, bytes: body.length, body });
  } catch (e) {
    res.status(502).json({ error: e.name === "AbortError" ? "request timed out" : e.message });
  }
});

// Force the terminal to pull fresh configuration from the backend. The app only
// requests /terminal/configurations at startup (it otherwise polls on its own
// `terminal_interval`), so the lever is a restart: force-stop, then relaunch.
// This is deliberately explicit rather than dressed up as a "refresh" — it ends
// whatever session is on screen.
// ---------- Configuration snapshots ----------
// Baselines for "what changed since last time" must outlive a browser reload and
// a server restart, so they live on disk rather than in page state. Keyed by
// caller (e.g. "device:<serial>", "user:<phone>") so a per-user baseline is only
// ever compared against the same user.
const SNAP_FILE = path.join(ROOT, "config-snapshots.json");

async function readSnapshots() {
  try {
    return JSON.parse(await fs.readFile(SNAP_FILE, "utf8"));
  } catch {
    return {};
  }
}

app.get("/api/config-snapshot", async (req, res) => {
  const key = req.query.key;
  if (!key) return res.status(400).json({ error: "key is required" });
  const all = await readSnapshots();
  res.json(all[key] || null);
});

app.post("/api/config-snapshot", async (req, res) => {
  const { key, value } = req.body || {};
  if (!key) return res.status(400).json({ error: "key is required" });
  const all = await readSnapshots();
  all[key] = { value, savedAt: new Date().toISOString() };
  try {
    await fs.writeFile(SNAP_FILE, JSON.stringify(all, null, 2));
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true, savedAt: all[key].savedAt });
});

// Poll the UI hierarchy until `value` appears (by text), or give up. Used to wait
// for the app to actually reach its keypad after a restart — boot time varies.
async function waitForDeviceText(serial, value, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const nodes = parseNodes(await adb.uiDumpXml(serial));
      if (nodeExists(nodes, { by: "text", value, exact: true })) return nodes;
    } catch {
      /* screen busy mid-transition — retry */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

// Type a number on the terminal's on-screen keypad, then confirm. Mirrors the
// engine's `enterNumber`/`tapText` steps (tap the digit whose text matches), but
// standalone so a config reload doesn't need a saved flow.
async function loginOnDevice(serial, phone) {
  const nodes = await waitForDeviceText(serial, "OK");
  if (!nodes) throw new Error("terminal did not reach the login keypad after the restart");
  let current = nodes;
  for (const ch of String(phone)) {
    if (!/\d/.test(ch)) continue;
    let node = findNode(current, { by: "text", value: ch, exact: true });
    if (!node) {
      current = parseNodes(await adb.uiDumpXml(serial)); // re-read once, then fail loudly
      node = findNode(current, { by: "text", value: ch, exact: true });
      if (!node) throw new Error(`keypad digit "${ch}" not found`);
    }
    await adb.inputTap(serial, node.center.x, node.center.y);
    await new Promise((r) => setTimeout(r, 250));
  }
  const ok = findNode(parseNodes(await adb.uiDumpXml(serial)), { by: "text", value: "OK", exact: true });
  if (!ok) throw new Error(`"OK" button not found after entering the number`);
  await adb.inputTap(serial, ok.center.x, ok.center.y);
}

app.post("/api/device/reload-config", async (req, res) => {
  const { serial, appId, phone } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  if (!appId) return res.status(400).json({ error: "appId is required" });
  try {
    await adb.forceStop(serial, appId);
    await new Promise((r) => setTimeout(r, 1500)); // let the process actually die
    await adb.launchApp(serial, appId);

    // Optionally log a customer in, so the per-user feature call is re-issued too
    // — a reload that only restarts exercises the device half of the config.
    let login = null;
    if (phone) {
      try {
        await loginOnDevice(serial, phone);
        login = { ok: true, phone };
      } catch (e) {
        login = { ok: false, phone, error: e.message }; // report, don't fail the reload
      }
    }
    res.json({ ok: true, appId, login });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Package of the app currently focused on the device — lets the UI fill in the
// real package name instead of the user having to know/guess it.
app.get("/api/foreground-package", async (req, res) => {
  if (!req.query.serial) return res.status(400).json({ error: "serial is required" });
  try {
    res.json({ pkg: await adb.currentPackage(req.query.serial) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Charge and foreground window, for the home page's device card.
app.get("/api/device/health", async (req, res) => {
  if (!req.query.serial) return res.status(400).json({ error: "serial is required" });
  try {
    res.set("Cache-Control", "no-store").json(await adb.inBackground(() => adb.deviceHealth(req.query.serial)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Screens (reusable assertion targets) ----------
app.get("/api/screens", async (_req, res) => res.json(await screensStore.listScreens()));
app.post("/api/screens", async (req, res) => {
  try {
    res.json(await screensStore.saveScreen(req.body || {}));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, details: e.details });
  }
});
app.put("/api/screens/:id", async (req, res) => {
  try {
    res.json(await screensStore.saveScreen({ ...(req.body || {}), id: req.params.id }));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, details: e.details });
  }
});
app.delete("/api/screens/:id", async (req, res) => {
  res.json({ ok: await screensStore.deleteScreen(req.params.id) });
});
// Section registry (add/rename/delete section names).
app.get("/api/sections", async (_req, res) => res.json(await screensStore.listSections()));
app.post("/api/sections", async (req, res) => {
  try {
    res.json(await screensStore.addSection((req.body || {}).name));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.put("/api/sections", async (req, res) => {
  const { oldName, newName } = req.body || {};
  try {
    res.json(await screensStore.renameSection(oldName, newName));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.put("/api/sections/reorder", async (req, res) => {
  try {
    res.json(await screensStore.reorderSections((req.body || {}).order));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete("/api/sections/:name", async (req, res) => {
  res.json(await screensStore.deleteSection(req.params.name));
});

// Capture the device's current screen as this screen's reference picture.
app.post("/api/screens/:id/image", async (req, res) => {
  const { serial, lang } = req.body || {};
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    const png = await adb.screencap(serial);
    // Best-effort: stamps the screen with the build the picture came from.
    const version = await adb.packageVersion(serial, DEFAULT_APP_ID);
    res.json(await screensStore.saveImage(req.params.id, png, lang, version));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Number pools (unique values per run) ----------
app.get("/api/number-pools", async (_req, res) => res.json(await pools.listPools()));
app.post("/api/number-pools", async (req, res) => {
  try { res.json(await pools.savePool(req.body || {})); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.put("/api/number-pools/:id", async (req, res) => {
  try { res.json(await pools.savePool({ ...(req.body || {}), id: req.params.id })); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete("/api/number-pools/:id", async (req, res) => {
  res.json({ ok: await pools.deletePool(req.params.id) });
});
app.post("/api/number-pools/:id/reset", async (req, res) => {
  try { res.json(await pools.resetPool(req.params.id)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Folders ----------
app.get("/api/folders", async (_req, res) => res.json(await store.listFolders()));
app.post("/api/folders", async (req, res) => {
  try {
    res.json(await store.createFolder(req.body || {}));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.put("/api/folders/:id", async (req, res) => {
  try {
    res.json(await store.updateFolder(req.params.id, req.body || {}));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete("/api/folders/:id", async (req, res) => {
  try {
    res.json({ ok: await store.deleteFolder(req.params.id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Validation (read-only; does not persist) ----------
app.post("/api/validate/flow", (req, res) => {
  res.json(validateFlow(req.body || {}));
});
app.post("/api/validate/screen", (req, res) => {
  res.json(validateScreen(req.body || {}));
});

// ---------- Flow CRUD ----------
app.get("/api/flows", async (_req, res) => res.json(await store.listFlows()));
// Move a flow into a folder (body: { folderId } | null for top level).
app.post("/api/flows/:id/move", async (req, res) => {
  try {
    res.json(await store.moveFlow(req.params.id, (req.body || {}).folderId ?? null));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
// Copy a flow into a folder (body: { folderId, name? }). Used by the flow list's
// "copy to folder" action — e.g. pulling tests into the Regression folder. The
// UI copies a whole selection by calling this once per flow.
app.post("/api/flows/:id/copy", async (req, res) => {
  try {
    res.json(await store.copyFlow(req.params.id, req.body || {}));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, details: e.details });
  }
});
app.get("/api/flows/:id", async (req, res) => {
  const flow = await store.getFlow(req.params.id);
  if (!flow) return res.status(404).json({ error: "not found" });
  res.json(flow);
});
// Free-text instruction -> a draft flow written by Claude. Not saved: the editor
// opens it so it is reviewed before Save. Takes a minute or two.
app.post("/api/flows/generate", async (req, res) => {
  const instruction = String(req.body?.instruction || "").trim();
  if (!instruction) return res.status(400).json({ error: "Write what the test should do" });
  // folderId: the folder the person picked ("" / null = top level). Absent = let Claude pick.
  const hasFolder = req.body && "folderId" in req.body;
  const folderId = hasFolder ? req.body.folderId || null : undefined;
  try {
    let text = instruction;
    if (hasFolder) {
      const folder = folderId && (await store.listFolders()).find((f) => f.id === folderId);
      if (folderId && !folder) return res.status(400).json({ error: "That folder no longer exists" });
      text += folder
        ? `\n\n(The test goes in the folder "${folder.name}": set folderId to "${folder.id}".)`
        : "\n\n(The test goes at the top level: leave folderId out.)";
    }
    const out = await generateFlow({ instruction: text, store, screensStore, pools: await pools.listPools() });
    if (hasFolder) {
      if (folderId) out.flow.folderId = folderId;
      else delete out.flow.folderId;
    }
    res.json(out);
  } catch (e) {
    console.warn(`  ai-author: ${e.message}`);
    res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message });
  }
});
// "Edit with AI": change an existing test from a plain-language instruction. The
// body carries the flow as it stands in the editor (unsaved edits included). The
// answer is a draft — nothing is saved; the editor shows it for review.
app.post("/api/flows/:id/ai-edit", async (req, res) => {
  const instruction = String(req.body?.instruction || "").trim();
  if (!instruction) return res.status(400).json({ error: "Write what should change" });
  const current = req.body?.flow && typeof req.body.flow === "object" ? req.body.flow : await store.getFlow(req.params.id);
  if (!current) return res.status(404).json({ error: "flow not found" });
  const { createdAt, updatedAt, steps, ...shown } = current;
  const text =
    `Edit the existing test below. Do NOT write a new test from scratch.\n` +
    `<current_test id="${req.params.id}">\n${JSON.stringify(shown)}\n</current_test>\n\n` +
    `Change only what the instruction asks for. Keep everything else exactly as it is: the name (unless asked), ` +
    `folderId, description, variables, flags (approved, regression, buildingBlock), screen order, and every screen ` +
    `and step the instruction does not touch, verbatim. A screen must never include this test itself ` +
    `(no includeFlow "${req.params.id}"). Submit the complete updated test. In summary, say what you changed.\n\n` +
    `<instruction>\n${instruction}\n</instruction>`;
  try {
    const out = await generateFlow({ instruction: text, store, screensStore, pools: await pools.listPools() });
    // Identity and bookkeeping are not Claude's to change.
    const keep = ["folderId", "description", "approved", "regression", "buildingBlock", "diffNote"];
    for (const k of keep) { if (k in current) out.flow[k] = current[k]; else delete out.flow[k]; }
    out.flow.id = req.params.id;
    if (createdAt) out.flow.createdAt = createdAt;
    res.json(out);
  } catch (e) {
    console.warn(`  ai-author (edit): ${e.message}`);
    res.status(e.status && e.status < 500 ? e.status : 502).json({ error: e.message });
  }
});
app.post("/api/flows", async (req, res) => {
  try {
    res.json(await store.saveFlow(req.body));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, details: e.details });
  }
});
app.put("/api/flows/:id", async (req, res) => {
  try {
    const flow = { ...req.body, id: req.params.id };
    res.json(await store.saveFlow(flow));
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message, details: e.details });
  }
});
app.delete("/api/flows/:id", async (req, res) => {
  res.json({ ok: await store.deleteFlow(req.params.id) });
});

// ---------- Restart ----------
// Relaunch the server so freshly changed code is loaded. Works no matter how
// the app was started (npm start / node / start.bat): a fresh detached process
// is spawned, then this one exits. The new instance retries the port bind until
// this process releases it (see startServer below), so there's no race.
app.post("/api/restart", (_req, res) => {
  res.json({ ok: true });
  console.log("\n  Restart requested — relaunching server...\n");
  setTimeout(() => {
    let child;
    try {
      // The replacement must NOT inherit this process's stdio. Whenever the server
      // was started from a console or pipe that dies with it — a terminal window
      // since closed, a parent shell that has exited — the child's first
      // console.log writes to a dead handle, throws, and the process is gone
      // before it ever binds the port. The restart then looks like the server
      // simply never came back. Fresh handles onto server-run.log always work,
      // and double as the log of a server nobody is watching a console for.
      const out = openSync(path.join(ROOT, "server-run.log"), "a");
      child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        detached: true,
        stdio: ["ignore", out, out],
        cwd: ROOT,
        env: process.env,
      });
    } catch (e) {
      console.error("Failed to spawn new instance:", e.message);
      return; // nothing took over — staying up beats exiting into nothing
    }
    // Only hand the port over once the replacement actually exists.
    child.once("spawn", () => {
      child.unref();
      process.exit(0);
    });
    child.once("error", (e) => console.error("Restart failed, staying up:", e.message));
  }, 200);
});

// ---------- Runs ----------

// An E2E flow is written as a sequence of existing tests: a screen of the form
// { includeFlow: "<flow id>" } is replaced by that flow's screens, each tagged
// with the included flow's target so the engine knows which driver to use. The
// included flow's variables come along too (the host's own win on a name clash).
// One level deep only — deep enough to compose tests, shallow enough that a flow
// can't include itself into a loop.
async function expandIncludes(flow, depth = 0) {
  const list = Array.isArray(flow.screens) ? flow.screens : [];
  if (!list.some((sc) => sc && sc.includeFlow)) return flow;
  if (depth > 3) throw new Error(`"${flow.name}" nests includeFlow too deeply`);
  const screens = [];
  const vars = [];
  for (const sc of list) {
    if (!sc || !sc.includeFlow) { screens.push(sc); continue; }
    const inc = await store.getFlow(sc.includeFlow);
    if (!inc) throw new Error(`"${flow.name}" includes unknown flow "${sc.includeFlow}"`);
    const sub = await expandIncludes(inc, depth + 1);
    const target = sub.target || "ntr";
    // The including flow can relax screens it doesn't need: `optionalScreens`
    // names screens of the included flow that this flow only runs when they
    // show up (e.g. a closing confirmation the E2E test doesn't depend on). The
    // included flow itself is untouched, so it still requires them when run alone.
    const relax = new Set((Array.isArray(sc.optionalScreens) ? sc.optionalScreens : []).map((n) => String(n).toLowerCase()));
    for (const s of sub.screens || []) {
      const opt = s && relax.has(String(s.name || "").toLowerCase()) && !s.optional
        ? { optional: true, optionalTimeout: sc.optionalTimeout ?? 20000 }
        : {};
      screens.push({ ...s, ...opt, target: s.target || target });
    }
    vars.push(...(sub.variables || []));
  }
  const names = new Set((flow.variables || []).map((v) => v && v.name));
  const merged = [...vars.filter((v) => v && !names.has(v.name)), ...(flow.variables || [])];
  return { ...flow, screens, variables: merged };
}

// Every target a flow drives: its own, plus any named by an individual screen.
const targetsOf = (f) => [
  ...new Set([f.target || "ntr", ...(f.screens || []).map((sc) => sc && sc.target).filter(Boolean)]),
];

// Values given for one run ({ name: value }), over what the flows declare. Returns
// an error message instead when the shape is wrong.
function parseVarOverrides(raw) {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return 'vars must be an object of { name: "value" }';
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!/^\w+$/.test(k)) return `vars: "${k}" is not a variable name`;
    if (v == null || typeof v === "object") return `vars: "${k}" needs a text or number value`;
    out[k] = String(v);
  }
  return out;
}

// Body: { serial, flowIds: [...], ntrVersion, repeat?, vars?, ntrVersionFromDevice? }
//   -> runs the flows sequentially on the device. `vars` sets variable values for this
//   run only (they win over the flow's own); `ntrVersionFromDevice` reads the installed
//   NTR version off the terminal when no ntrVersion is typed.
app.post("/api/run", async (req, res) => {
  const { serial, flowIds, repeat: repeatRaw, ntrVersion: ntrVersionRaw, ntrVersionFromDevice, vars: varsRaw } = req.body || {};
  if (!Array.isArray(flowIds) || !flowIds.length)
    return res.status(400).json({ error: "flowIds must be a non-empty array" });
  const varOverrides = parseVarOverrides(varsRaw);
  if (typeof varOverrides === "string") return res.status(400).json({ error: varOverrides });

  const baseFlows = [];
  for (const id of flowIds) {
    const f = await store.getFlow(id);
    if (!f) continue;
    try { baseFlows.push(await expandIncludes(f)); }
    catch (e) { return res.status(400).json({ error: e.message }); }
  }
  if (!baseFlows.length) return res.status(400).json({ error: "no valid flows" });

  // Which target a flow drives is a property of the flow: web flows carry
  // target:"web" and need no device; NTR flows (the default) need a serial. A
  // selection may mix the two — a folder like General or Regression naturally holds
  // both — so the flows are grouped by target and the run swaps drivers between the
  // groups (see executeRun). NTR first: the device work is the slow half.
  const targetOf = (f) => f.target || "ntr";
  const grouped = [...baseFlows.filter((f) => targetOf(f) === "ntr"), ...baseFlows.filter((f) => targetOf(f) !== "ntr")];
  const targets = [...new Set(grouped.flatMap(targetsOf))];
  if (targets.includes("ntr") && !serial) return res.status(400).json({ error: "serial is required" });
  // The NTR build under test, typed by whoever started the run, so a result in
  // history can be traced back to the version it ran against. Free text (builds
  // are named like "3.14.2" or "1.0.0-test-LS-17693-ntr-1.0.0-combined.145.g6ce5c26"),
  // trimmed and capped well above the longest real build name.
  let ntrVersion = String(ntrVersionRaw ?? "").trim().slice(0, 200) || null;
  if (targets.includes("ntr") && !ntrVersion && ntrVersionFromDevice) {
    ntrVersion = await adb.packageVersion(serial, DEFAULT_APP_ID);
    if (!ntrVersion) return res.status(400).json({ error: `could not read the NTR version from ${serial} — pass ntrVersion` });
  }
  if (targets.includes("ntr") && !ntrVersion) return res.status(400).json({ error: "ntrVersion is required" });

  // One in-flight run per device, and one web run at a time. A mixed run holds both
  // locks, so it conflicts with anything already using either.
  const lockKeysOf = (r) => {
    const ts = r.targets || [r.target || "ntr"]; // runs restored from disk predate `targets`
    const keys = [];
    if (ts.includes("ntr")) keys.push(String(r.deviceSerial));
    if (ts.some((t) => t !== "ntr")) keys.push("web");
    return keys;
  };
  const myKeys = lockKeysOf({ targets, deviceSerial: serial });
  const busy = [...runs.values()].find(
    (r) => r.status === "running" && lockKeysOf(r).some((k) => myKeys.includes(k))
  );
  if (busy) {
    return res.status(409).json({
      error: `device busy: run ${busy.id} is still running on ${lockKeysOf(busy).join(", ")}`,
      runId: busy.id,
    });
  }

  // Optional repeat: run the whole selection N times back-to-back. Each iteration
  // re-allocates the flow's variables (a fresh phone number, etc.) and resets the
  // session between runs, so repeating an enroll flow enrolls N distinct users.
  const repeat = Math.min(Math.max(parseInt(repeatRaw, 10) || 1, 1), 1000);
  const flows = [];
  for (let i = 0; i < repeat; i++) flows.push(...grouped);

  const runId = nextRunId();
  const run = {
    id: runId,
    status: "running",
    // `target` stays a single value for older consumers (history rows, the xlsx
    // export); `targets` is the full set the run actually drives.
    target: targets.length === 1 ? targets[0] : "mixed",
    targets,
    deviceSerial: targets.includes("ntr") ? serial : null,
    ntrVersion: targets.includes("ntr") ? ntrVersion : null,
    repeat,
    items: flows.map((f, i) => ({
      flowId: f.id,
      target: f.target || "ntr",
      name: repeat > 1 ? `${f.name} #${Math.floor(i / grouped.length) + 1}` : f.name,
      status: "pending",
    })),
    events: [],
    abCaptures: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  runs.set(runId, run);
  res.json({ runId, repeat });

  // Fire and forget; progress streams over the WebSocket.
  executeRun(run, flows, serial, { varOverrides }).catch((e) => {
    run.status = "error";
    run.finishedAt = new Date().toISOString();
    emit(run, "run-error", { error: e.message });
  });
});

// A frame of the browser a running run drives (the web half of the monitors).
// 204 when the run has no browser open (yet, or any more).
app.get("/api/run/:id/web-screen", async (req, res) => {
  const drv = liveWebDrivers.get(req.params.id);
  if (!drv || !drv.liveFrame) return res.status(204).end();
  try {
    const jpg = await drv.liveFrame();
    if (!jpg) return res.status(204).end();
    res.set("Content-Type", "image/jpeg").set("Cache-Control", "no-store").send(jpg);
  } catch {
    res.status(204).end(); // mid-navigation, or the page just closed — the next poll retries
  }
});

// Request cancellation of an in-flight run. The engine checks the flag between steps/flows.
app.post("/api/run/:id/stop", (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: "not found" });
  if (run.status !== "running") return res.status(400).json({ error: "run is not running" });
  run.cancelRequested = true;
  emit(run, "run-stopping", {});
  res.json({ ok: true });
});

// Clear run history (removes all runs that are not currently running, in-memory and on-disk).
app.delete("/api/runs", async (_req, res) => {
  let removed = 0;
  for (const [id, r] of runs) {
    if (r.status === "running") continue;
    runs.delete(id);
    removed++;
    try {
      await fs.rm(path.join(RUNS_DIR, id), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  res.json({ ok: true, removed });
});

// Delete a single run from history (in-memory and on-disk). Running runs are protected.
app.delete("/api/runs/:id", async (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: "not found" });
  if (run.status === "running") return res.status(400).json({ error: "run is running" });
  runs.delete(req.params.id);
  try {
    await fs.rm(path.join(RUNS_DIR, req.params.id), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  res.json({ ok: true });
});

// Per-flow durations, rolled up from the persisted run history (`runs` is hydrated
// from every kept run.json at startup, so this needs no separate store). Only
// passed items count: a flow that failed halfway is not a sample of how long it
// takes, and the Run view uses avgMs as the yardstick for its progress bar.
const TIMING_SAMPLES = 20; // recent runs only, so the average tracks current behaviour
const RECENT_RESULTS = 5; // per-flow result history shown in the Run picker
app.get("/api/flow-timings", (_req, res) => {
  const byFlow = {};
  const resultsByFlow = {};
  // Newest first, so the first item seen per flow is its last run and the slice
  // below keeps the most recent samples.
  const ordered = [...runs.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  for (const r of ordered) {
    // Items reversed too: a repeated run holds several samples of the same flow in
    // execution order, so the last one is at the end, not the start.
    for (const it of [...(r.items || [])].reverse()) {
      if (!it || !it.flowId) continue;
      // Every outcome counts here — the Run picker shows the last few results,
      // failures included.
      const results = (resultsByFlow[it.flowId] ||= []);
      if (results.length < RECENT_RESULTS)
        results.push({ status: it.status, at: r.startedAt || null, runId: r.id, durationMs: it.durationMs ?? null });
      if (it.status !== "passed") continue;
      if (typeof it.durationMs !== "number" || !(it.durationMs > 0)) continue;
      (byFlow[it.flowId] ||= []).push(it.durationMs);
    }
  }
  const out = {};
  // A flow that has only ever failed has results but no timings, so the union of
  // both maps decides which flows appear.
  for (const flowId of new Set([...Object.keys(byFlow), ...Object.keys(resultsByFlow)])) {
    const recent = (byFlow[flowId] || []).slice(0, TIMING_SAMPLES);
    out[flowId] = {
      lastMs: recent[0],
      avgMs: recent.length ? Math.round(recent.reduce((a, b) => a + b, 0) / recent.length) : null,
      samples: recent.length,
      recent: resultsByFlow[flowId] || [],
    };
  }
  res.json(out);
});

app.get("/api/runs", (_req, res) => {
  const list = [...runs.values()]
    .map((r) => {
      const items = r.items || [];
      const count = (s) => items.filter((i) => i.status === s).length;
      // Roll A/B captures up into a per-label variant distribution so history
      // can show "credit-card: 3× a1b2 · 2× c3d4" without the full capture list.
      const abByLabel = {};
      for (const c of r.abCaptures || []) {
        const label = c.label || "ab";
        (abByLabel[label] ||= {})[c.variantId] = (abByLabel[label][c.variantId] || 0) + 1;
      }
      const ab = Object.entries(abByLabel).map(([label, counts]) => ({
        label,
        total: Object.values(counts).reduce((a, b) => a + b, 0),
        variants: Object.entries(counts)
          .map(([id, count]) => ({ id, count }))
          .sort((a, b) => b.count - a.count),
      }));
      return {
        id: r.id,
        status: r.status,
        deviceSerial: r.deviceSerial,
        ntrVersion: r.ntrVersion || null,
        items: r.items,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        // Precomputed roll-up so the history list can show a per-run summary
        // without fetching each run's full event log / captures.
        summary: {
          total: items.length,
          passed: count("passed"),
          failed: count("failed") + count("error"),
          skipped: count("skipped"),
          durationMs:
            r.startedAt && r.finishedAt ? new Date(r.finishedAt) - new Date(r.startedAt) : null,
          abSamples: (r.abCaptures || []).length,
          ab,
          // Captured screens (screenshot steps, failure shots, A/B samples) — history
          // uses this to offer the screens report only for runs that have one.
          screens: (r.events || []).filter(isCaptureEvent).length,
        },
      };
    })
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  res.json(list);
});

// Export run history to an .xlsx workbook: a "Runs" summary sheet (one row per
// run) plus a "Flows" sheet with per-flow detail. Registered before /:id so the
// literal "export.xlsx" path isn't captured as a run id.
// Optional filter, matching the History version picker: ?version=<v> exports only
// runs on that NTR version, ?version= with ?noVersion=1 only runs with none recorded.
app.get("/api/runs/export.xlsx", (req, res) => {
  const wantNone = req.query.noVersion === "1";
  const wantVersion = typeof req.query.version === "string" ? req.query.version : "";
  const all = [...runs.values()]
    .filter((r) => (wantNone ? !r.ntrVersion : !wantVersion || r.ntrVersion === wantVersion))
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));

  const fmtDur = (r) =>
    r.startedAt && r.finishedAt ? Math.round(((new Date(r.finishedAt) - new Date(r.startedAt)) / 1000) * 10) / 10 : "";

  const abBreakdown = (r) => {
    const byLabel = {};
    for (const c of r.abCaptures || []) {
      const label = c.label || "ab";
      (byLabel[label] ||= {})[c.variantId] = (byLabel[label][c.variantId] || 0) + 1;
    }
    return Object.entries(byLabel)
      .map(([label, counts]) => {
        const parts = Object.entries(counts)
          .sort((a, b) => b[1] - a[1])
          .map(([id, n]) => `${id.slice(0, 8)} ${n}x`)
          .join(", ");
        return `${label}: ${parts}`;
      })
      .join(" | ");
  };

  const count = (items, s) => items.filter((i) => i.status === s).length;

  const runsSheet = [
    ["Run ID", "Status", "Started", "Finished", "Duration (s)", "Device", "NTR Version", "Flows", "Passed", "Failed", "Skipped", "Flow Details", "A/B Samples", "A/B Breakdown"],
  ];
  const flowsSheet = [["Run ID", "Started", "NTR Version", "Flow", "Status", "Error", "Variables"]];

  for (const r of all) {
    const items = r.items || [];
    runsSheet.push([
      r.id,
      r.status,
      r.startedAt || "",
      r.finishedAt || "",
      fmtDur(r),
      r.deviceSerial || "",
      r.ntrVersion || "",
      items.length,
      count(items, "passed"),
      count(items, "failed") + count(items, "error"),
      count(items, "skipped"),
      items.map((i) => `${i.name} [${i.status}]`).join(" · "),
      (r.abCaptures || []).length,
      abBreakdown(r),
    ]);
    for (const i of items) {
      flowsSheet.push([
        r.id,
        r.startedAt || "",
        r.ntrVersion || "",
        i.name,
        i.status,
        i.error || "",
        i.vars ? Object.entries(i.vars).map(([k, v]) => `${k}=${v}`).join(", ") : "",
      ]);
    }
  }

  const buf = buildXlsx([
    { name: "Runs", rows: runsSheet },
    { name: "Flows", rows: flowsSheet },
  ]);
  const stamp = new Date().toISOString().slice(0, 10);
  // Filename says which version it holds; the version is user text, so keep it to
  // filename-safe characters.
  const tag = wantNone ? "-no-version" : wantVersion ? "-ntr-" + wantVersion.replace(/[^\w.-]+/g, "_") : "";
  res
    .set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    .set("Content-Disposition", `attachment; filename="ntr-run-history${tag}-${stamp}.xlsx"`)
    .send(buf);
});

app.get("/api/runs/:id", (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: "not found" });
  res.json(run);
});

// A/B report as a standalone HTML page — viewable in any browser, and opened on
// the terminal itself (see /show-on-device). Images are the per-variant
// screenshots already served under /runs/<id>/.
app.get("/api/runs/:id/ab-report", (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).send("run not found");
  res.set("Content-Type", "text/html; charset=utf-8").send(renderAbReportHtml(run));
});

// Every screen a run captured, both halves side by side: the main LCD's PNG and
// the mini panel drawn from the view tree recorded with it. Built from the run's
// own events, so it works for a finished run reloaded from run.json — the live Run
// tab is cleared on the next run, this page is not.
app.get("/api/runs/:id/screens", (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).send("run not found");
  res.set("Content-Type", "text/html; charset=utf-8").send(renderScreensReportHtml(run));
});

// Show the A/B report on the device screen: set up adb reverse so the terminal's
// browser can reach this server, then open the report URL in Chrome.
app.post("/api/runs/:id/show-on-device", async (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: "run not found" });
  const serial = (req.body && req.body.serial) || run.deviceSerial;
  if (!serial) return res.status(400).json({ error: "serial is required" });
  try {
    await adb.collapseStatusBar(serial); // make sure no shade is covering the screen
    await adb.reverse(serial, PORT); // let the terminal's browser reach this server
    try { await adb.enableChromeNoFirstRun(serial); } catch { /* best-effort */ }
    await adb.openInChrome(serial, `http://localhost:${PORT}/api/runs/${encodeURIComponent(run.id)}/ab-report`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// The mini panel's layout box; a node reporting past it scales the drawing instead
// of being clipped, so a firmware with a different panel still lines up.
const MINI_PANEL = { w: 480, h: 320 };

// Rough text width in px — SVG has no measuring API server-side, and a font that
// overflows its box reads as a bug. 0.58em per glyph is close enough for a label.
const fitPx = (text, maxW, startPx) =>
  Math.max(8, Math.min(Math.round(startPx), Math.floor(maxW / (0.58 * Math.max(1, String(text).length)))));

// Greedy word wrap to a line length in characters.
function wrapLines(s, maxChars) {
  const max = Math.max(8, Math.floor(maxChars));
  const lines = [];
  for (const word of String(s).split(/\s+/)) {
    const line = lines[lines.length - 1];
    if (line && (line + " " + word).length <= max) lines[lines.length - 1] = line + " " + word;
    else lines.push(word);
  }
  return lines.length ? lines : [""];
}

/**
 * The mini LCD as SVG, drawn from the view tree's bounds and text. This is a
 * wireframe, not a capture — adb cannot photograph the panel — and the page that
 * embeds it says so rather than passing the drawing off as a screenshot. Mirrors
 * drawMiniPanel() in public/app.js, which does the same job on canvas.
 */
function miniPanelSvg(mini, note) {
  const nodes = (mini && mini.nodes) || [];
  const srcW = Math.max(MINI_PANEL.w, ...nodes.map((n) => n.bounds.x2));
  const srcH = Math.max(MINI_PANEL.h, ...nodes.map((n) => n.bounds.y2));
  const text = (s, x, y, px, fill) =>
    `<text x="${x}" y="${y}" fill="${fill}" font-size="${px}" text-anchor="middle" dominant-baseline="middle">${esc(s)}</text>`;

  let body = "";
  if (!mini) {
    // Wrapped, not shrunk: these notes are sentences, and one squeezed to 9px to fit
    // the panel's width is unreadable exactly when it's the only thing to read.
    const px = 18;
    const lines = wrapLines(note || "no mini-LCD subtree in the current window", (srcW - 40) / (0.58 * px));
    const top = srcH / 2 - ((lines.length - 1) * px * 1.35) / 2;
    body = lines.map((l, i) => text(l, srcW / 2, top + i * px * 1.35, px, "#8b93a7")).join("");
  } else {
    for (const n of nodes) {
      const b = n.bounds;
      const bw = b.x2 - b.x1;
      const bh = b.y2 - b.y1;
      // Zero-sized nodes are the layout's GONE placeholders — nothing is on screen.
      if (bw <= 1 || bh <= 1) continue;
      const cx = (b.x1 + b.x2) / 2;
      const cy = (b.y1 + b.y2) / 2;
      if (n.text) {
        body += text(n.text, cx, cy, fitPx(n.text, bw - 6, Math.min(bh * 0.62, 30)), "#f2f5fa");
      } else if (/Image(View|Button)$/.test(n.className)) {
        // An image the panel is showing: we have no pixels for it, only where it
        // sits and what it is called. A soft tile with a picture glyph stands in,
        // as drawMiniImagePlaceholder() does on canvas.
        const id = (n.resourceId || "").split("/").pop();
        const labelPx = Math.min(11, bh * 0.16);
        const label = id && bh > 40 && labelPx >= 8 && id.length * labelPx * 0.58 <= bw - 8 ? id : "";
        const room = bh - (label ? labelPx * 1.6 : 0);
        const g = Math.min(bw * 0.5, room * 0.5, 44);
        const gh = g * 0.8;
        const gx = cx - g / 2;
        const gy = b.y1 + room / 2 - g * 0.4;
        const sw = Math.max(1, g / 14).toFixed(1);
        const pt = (fx, fy) => `${(gx + g * fx).toFixed(1)},${(gy + gh * fy).toFixed(1)}`;
        body += `<rect x="${b.x1}" y="${b.y1}" width="${bw}" height="${bh}" rx="${Math.min(8, bw / 5, bh / 5)}" fill="#6c7f9c" fill-opacity=".16"/>` +
          `<rect x="${gx}" y="${gy}" width="${g}" height="${gh}" rx="${g / 8}" fill="none" stroke="#6c7f9c" stroke-width="${sw}"/>` +
          `<circle cx="${gx + g * 0.3}" cy="${gy + gh * 0.32}" r="${g * 0.08}" fill="#6c7f9c"/>` +
          `<polyline points="${pt(0.1, 0.85)} ${pt(0.38, 0.55)} ${pt(0.55, 0.72)} ${pt(0.7, 0.45)} ${pt(0.9, 0.85)}" fill="none" stroke="#6c7f9c" stroke-width="${sw}" stroke-linejoin="round"/>`;
        if (label) body += text(label, cx, gy + gh + labelPx * 1.1, labelPx, "#6c7f9c");
      }
    }
  }
  return `<svg class="mini" viewBox="0 0 ${srcW} ${srcH}" xmlns="http://www.w3.org/2000/svg" font-family="system-ui, sans-serif">
    <rect x="1" y="1" width="${srcW - 2}" height="${srcH - 2}" fill="#0d0f14" stroke="#3a4152" stroke-width="2"/>${body}</svg>`;
}

/**
 * Every screen a run captured, as a standalone HTML page: the main LCD's PNG next
 * to the mini panel recorded at the same moment. A main-screen-only report drops
 * half of what the terminal showed, and a mini-side regression with it.
 */
function renderScreensReportHtml(run) {
  const shots = (run.events || []).filter(isCaptureEvent).map(captureFromEvent);
  const items = run.items || [];

  // Group by flow item, so a repeated run reads as "this screen, on run #3".
  const byItem = new Map();
  for (const s of shots) {
    const k = s.itemIndex ?? 0;
    if (!byItem.has(k)) byItem.set(k, []);
    byItem.get(k).push(s);
  }

  let body = "";
  if (!shots.length)
    body = `<p class="empty">This run captured no screens. Add a <b>screenshot</b> step to a flow —
            failures capture one automatically.</p>`;
  for (const [idx, list] of [...byItem.entries()].sort((a, b) => a[0] - b[0])) {
    const item = items[idx] || {};
    body += `<h2>${esc(item.name || `Flow #${idx + 1}`)} <small>${esc(item.status || "")} · ${list.length} screen(s)</small></h2>`;
    for (const s of list) {
      body += `<div class="shot">
        <div class="cap"><b>${esc(s.name || "screen")}</b> <span class="mono">${esc(shortName(s.url))}</span></div>
        <div class="pair">
          <div class="half">
            <div class="lbl">Main LCD · captured</div>
            <a href="${esc(s.url || "#")}"><img src="${esc(s.url || "")}" alt="main screen"></a>
          </div>
          ${miniHalfHtml(s)}
        </div>
      </div>`;
    }
  }

  const when = run.startedAt ? new Date(run.startedAt).toLocaleString() : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Screens — ${esc(run.id)}</title><style>
    body{font-family:-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;padding:16px;background:#0e1116;color:#e6edf3}
    h1{margin:0 0 4px} .sub{color:#8b98a9;font-size:13px;margin-bottom:8px}
    h2{border-top:1px solid #2a323d;padding-top:14px;margin-top:22px;font-size:18px} h2 small{color:#8b98a9;font-weight:400;font-size:13px}
    .shot{margin:14px 0 22px} .cap{font-size:14px;margin-bottom:6px}
    .pair{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-start}
    .half{flex:1 1 300px;min-width:260px;max-width:420px}
    .lbl{color:#8b98a9;font-size:12px;margin-bottom:6px;min-height:30px}
    /* The main LCD is 800×1280: cap its height, or one screen fills the page. */
    .half img{max-height:520px;width:auto;max-width:100%;border:1px solid #2a323d;border-radius:8px;display:block}
    svg.mini{width:100%;border-radius:8px;display:block}
    .mtext{color:#c9d3de;font-size:12px;margin-top:8px;line-height:1.5}
    .mono{font-family:ui-monospace,Consolas,monospace;color:#8b98a9;font-size:12px} .empty{color:#8b98a9}
  </style></head><body>
    <h1>Run screens</h1><div class="sub">${esc(run.id)}${when ? " · " + esc(when) : ""}${run.deviceSerial ? " · " + esc(run.deviceSerial) : ""}</div>
    ${body}
  </body></html>`;
}

const shortName = (url) => String(url || "").split("/").pop();

// What counts as a captured screen: an explicit screenshot step, the shot a failure
// takes, and an A/B sample — all three go through the engine's paired capture.
const isCaptureEvent = (e) => e.event === "screenshot" || e.event === "ab-capture";

// Normalise a capture event to what the report renders; A/B samples carry a label
// and variant instead of a step name.
function captureFromEvent(e) {
  const d = e.data || {};
  if (e.event !== "ab-capture") return d;
  return { ...d, name: `A/B "${d.label}" · variant ${String(d.variantId || "").slice(0, 8)}` };
}

// The mini half of one capture. Three cases worth telling apart: the panel was
// read, the target has no panel (web runs — nothing to show), and the panel was
// never recorded (a run captured before captures were paired), which must not be
// drawn as an empty panel.
function miniHalfHtml(shot) {
  const recorded = "mini" in shot;
  if (recorded && !shot.mini && !shot.miniNote) return ""; // web run: one screen only
  const texts = shot.mini && shot.mini.texts && shot.mini.texts.length ? shot.mini.texts.join(" · ") : "";
  const note = recorded ? shot.miniNote : "the mini panel was not recorded for this capture";
  // Only claim a drawing when there is one — the no-panel cases draw the reason.
  // The view name comes from resource-ids, which the Android 12 unit's mini subtree
  // doesn't carry, so "unknown" is common: leave it out rather than label the panel
  // with it — the texts below say what it is.
  const named = shot.mini && shot.mini.view && shot.mini.view !== "unknown";
  const how = shot.mini && shot.mini.layoutOnly
    ? "layout only: a full-screen dialog hid the panel's text from adb"
    : "drawn from the view tree (adb cannot capture this panel)";
  const label = shot.mini
    ? `Mini LCD${named ? " — " + esc(shot.mini.view) : ""} · ${how}`
    : "Mini LCD · nothing to draw";
  return `<div class="half">
    <div class="lbl">${label}</div>
    ${miniPanelSvg(recorded ? shot.mini : null, note)}
    ${texts ? `<div class="mtext">${esc(texts)}</div>` : ""}
  </div>`;
}

// Render a run's A/B samples into a self-contained, mobile-friendly HTML page.
function renderAbReportHtml(run) {
  const caps = run.abCaptures || [];
  const byLabel = {};
  for (const c of caps) (byLabel[c.label || "ab"] ||= []).push(c);

  let body = "";
  if (!caps.length) body = `<p class="empty">No A/B samples were captured in this run.</p>`;
  for (const [label, list] of Object.entries(byLabel)) {
    const counts = {};
    for (const c of list) counts[c.variantId] = (counts[c.variantId] || 0) + 1;
    const variants = [...new Set(list.map((c) => c.variantId))].sort((a, b) => counts[b] - counts[a]);
    body += `<h2>${esc(label)} <small>${list.length} run(s) · ${variants.length} variant(s)</small></h2>`;
    body += `<div class="dist">`;
    for (const v of variants) {
      const s = list.find((c) => c.variantId === v);
      const pct = Math.round((counts[v] / list.length) * 100);
      body += `<div class="variant"><img src="${esc(s.url)}"><div class="meta"><b>${counts[v]}×</b> (${pct}%)<br><span class="mono">${esc(v.slice(0, 8))}</span></div></div>`;
    }
    body += `</div><div class="runs">`;
    for (const c of list.slice().sort((a, b) => (a.itemIndex ?? 0) - (b.itemIndex ?? 0))) {
      body += `<div class="run"><img src="${esc(c.url)}"><div class="rmeta"><b>Run #${(c.itemIndex ?? 0) + 1}</b><br>variant <span class="mono">${esc(c.variantId.slice(0, 8))}</span><br>seen <b>${counts[c.variantId]}×</b> total</div></div>`;
    }
    body += `</div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>A/B Report</title><style>
    body{font-family:-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;padding:16px;background:#0e1116;color:#e6edf3}
    h1{margin:0 0 4px} .sub{color:#8b98a9;font-size:13px;margin-bottom:8px}
    h2{border-top:1px solid #2a323d;padding-top:14px;margin-top:20px;font-size:18px} h2 small{color:#8b98a9;font-weight:400;font-size:13px}
    .dist{display:flex;flex-wrap:wrap;gap:14px} .variant{flex:1 1 44%;max-width:340px;text-align:center}
    .variant img{width:100%;border:1px solid #2a323d;border-radius:8px} .meta{font-size:15px;color:#c9d3de;margin-top:6px}
    .runs{margin-top:16px} .run{display:flex;gap:12px;align-items:center;padding:8px 0;border-bottom:1px solid #1c232d}
    .run img{width:90px;border:1px solid #2a323d;border-radius:6px} .rmeta{font-size:15px;line-height:1.5}
    .mono{font-family:ui-monospace,Consolas,monospace;color:#8b98a9;font-size:12px} .empty{color:#8b98a9}
  </style></head><body>
    <h1>A/B Report</h1><div class="sub">${esc(run.id)}</div>
    ${body}
  </body></html>`;
}

// Live-only events: `mini-frame` streams the mini panel's current content to the run
// aside. It is state, not history — recording one per screen change would grow
// run.json (and every /api/runs/:id response) with node lists nothing reads back.
// Captures keep their own copy of the panel, so the reports lose nothing.
const TRANSIENT_EVENTS = new Set(["mini-frame"]);

function emit(run, event, data) {
  // A/B samples are collected onto the run so the end-of-run report (and history)
  // can count variants without re-scanning the full event log.
  if (event === "ab-capture") (run.abCaptures ||= []).push(data);
  const payload = { runId: run.id, event, data, ts: Date.now() };
  if (!TRANSIENT_EVENTS.has(event)) run.events.push(payload);
  broadcast(payload);
}

// The app reports the lane's JBrain link only on the mini panel's welcome screen, so
// this is readable exactly when the terminal is idle at the keypad — which is where a
// run should start. Best-effort: a failed read says nothing rather than blocking.
async function noteJbrainAtStart(run, serial) {
  try {
    const { mini } = miniSnapshot(parseNodes(await adb.uiDumpXml(serial)));
    const state = jbrainState(mini);
    if (!state) return;
    emit(run, "log", {
      itemIndex: 0,
      index: -1,
      message:
        state === "up"
          ? "JBrain is connected (before the run)"
          : "JBrain is NOT connected before this run even starts — the terminal was already showing " +
            '"JBRAIN NOT CONNECTED"',
    });
  } catch {
    /* couldn't read the panel — not worth failing a run over */
  }
}

async function executeRun(run, flows, serial, { varOverrides = {} } = {}) {
  emit(run, "run-start", { deviceSerial: serial, target: run.target, flows: flows.map((f) => f.name) });
  const runDir = path.join(RUNS_DIR, run.id);
  await fs.mkdir(runDir, { recursive: true });

  // The between-steps cancellation check (see the flows loop below and
  // engine.js's isCancelled) only fires once the current step's own wait
  // elapses. A pathological flow — or a hand-edited flow JSON with an
  // oversized timeout — could otherwise hold this run, and its per-device 409
  // lock, "running" far longer than intended. Force a stop past a hard
  // ceiling regardless of what any individual step is doing.
  const runMaxMs = settings.get("runMaxMs");
  const watchdog = setTimeout(() => {
    if (run.status === "running") {
      run.cancelRequested = true;
      console.warn(`  [watchdog] run ${run.id} exceeded ${runMaxMs}ms — requesting stop`);
    }
  }, runMaxMs);

  // The driver is the target abstraction the run talks to (see driver.js): the NTR
  // terminal bound to a serial, or a web browser for web flows. A run may hold
  // both — /api/run groups the flows by target — so drivers are built on demand and
  // the previous one is torn down when the target changes.
  const liveLog = logcat ? { serial: logcat.serial, pkg: logcat.pkg } : null;
  // Every target the run has touched stays open until the run ends. A flow that
  // hops terminal -> POS -> terminal would otherwise lose the POS session on the
  // way back: closing the web driver closes the Guacamole tab with it.
  const drivers = new Map();
  let driver = null; // the most recently used one — what end-of-run reporting reads

  const releaseDrivers = async () => {
    for (const d of drivers.values()) {
      try { await d.endRun?.(); } catch { /* ignore */ }
    }
    drivers.clear();
    liveWebDrivers.delete(run.id);
    driver = null;
  };

  const driverFor = async (t) => {
    if (drivers.has(t)) return (driver = drivers.get(t));
    driver = createDriver({ target: t, serial });
    drivers.set(t, driver);
    if (t === "web") liveWebDrivers.set(run.id, driver);
    // Prepare the target before its flows execute. NTR: collapse any notification
    // shade and reset the log buffer. Web: launch the browser. Clearing the buffer
    // (`adb logcat -c`) also ends any concurrent `adb logcat` reader, which would
    // silently kill a live Logs-tab stream exactly when a run starts — the moment
    // you most want to watch it. Restart it afterwards.
    await driver.beginRun();
    if (t === "ntr") {
      // Read the JBrain link before the run touches anything. A test that ran with
      // the lane's JBrain already down behaves differently, and without this line a
      // terminal found disconnected afterwards looks like something the run did.
      await noteJbrainAtStart(run, serial);
      if (liveLog) {
        try { await startLogcat(liveLog.serial, liveLog.pkg); } catch { /* non-fatal */ }
      }
    }
    return driver;
  };
  try {

  // Resolve reusable screen definitions once for expectScreen assertions.
  const screenMap = Object.fromEntries((await screensStore.listScreens()).map((s) => [s.id, s]));

  let anyFailed = false;
  for (let idx = 0; idx < flows.length; idx++) {
    const flow = flows[idx];

    // If a stop was requested, mark this and every remaining flow as skipped.
    if (run.cancelRequested) {
      run.items[idx].status = "skipped";
      emit(run, "item-end", { index: idx, status: "skipped", error: null });
      continue;
    }

    run.items[idx].status = "running";
    run.items[idx].startedAt = new Date().toISOString();
    emit(run, "item-start", { index: idx, name: flow.name });

    // Per-test evidence folder: runs/<runId>/artifacts/<NN>-<test>/ (failure.png,
    // report.json, report.txt). Created only when something is written into it.
    const artifactDir = artifactRel(idx, run.items[idx].name || flow.name);
    let failure = null;
    let rec = null; // Android screen recording for this test (server/video.js)
    const ctx = {
      appId: flow.appId,
      runDir,
      artifactDir,
      urlBase: `/runs/${run.id}`,
      screens: screenMap,
      resetMode: settings.get("resetMode"),
      vars: {},
      emit: (ev, data) => {
        if (ev === "failure") failure = data;
        emit(run, ev, { ...data, itemIndex: idx });
      },
      isCancelled: () => run.cancelRequested,
      driverFor, // a screen may name its own target — see engine.js
    };

    let result;
    try {
      // Resolve a value per declared variable: from a number pool (a unique,
      // ever-incrementing number like a phone) or a generator (e.g. a randomized
      // fake e-mail). Pool-backed vars carry `pool`; generated vars carry `type`.
      const secretNames = new Set(); // vars whose value must never be logged/persisted
      for (const v of flow.variables || []) {
        if (!v || !v.name) continue;
        let value, source;
        if (Object.hasOwn(varOverrides, v.name)) {
          // Given for this run (POST /api/run `vars`, e.g. `npm run flow -- --var`).
          value = varOverrides[v.name];
          source = "set for this run";
        } else if (v.pool) {
          value = await pools.allocate(v.pool);
          source = "from pool";
        } else if (v.type) {
          value = fake.generate(v);
          source = "generated";
        } else if (v.env) {
          // Sourced from a server environment variable — keeps credentials out of
          // the flow JSON. Missing env var is a hard error (fail fast, don't type
          // an empty string into a login form).
          value = process.env[v.env];
          if (value === undefined) throw new Error(`Environment variable "${v.env}" (for ${v.name}) is not set`);
          source = `env ${v.env}`;
        } else if (v.value !== undefined) {
          value = v.value; // literal constant declared in the flow
          source = "constant";
        }
        if (value === undefined) continue;
        if (v.secret) secretNames.add(v.name);
        ctx.vars[v.name] = value;
        const shown = v.secret ? "•".repeat(8) : value;
        emit(run, "log", { itemIndex: idx, index: -1, message: `${v.name} = ${shown} (${source})` });
      }
      // A value given for a name the flow doesn't declare still reaches its steps.
      for (const [name, value] of Object.entries(varOverrides)) {
        if (Object.hasOwn(ctx.vars, name)) continue;
        ctx.vars[name] = value;
        emit(run, "log", { itemIndex: idx, index: -1, message: `${name} = ${value} (set for this run)` });
      }
      // Record vars for reproducibility, but mask secrets so they never reach run.json.
      run.items[idx].vars = Object.fromEntries(
        Object.entries(ctx.vars).map(([k, val]) => [k, secretNames.has(k) ? "••••••••" : val])
      );
      const drv = await driverFor(flow.target || "ntr");
      if ((flow.target || "ntr") === "ntr" && serial && process.env.NTR_VIDEO !== "0") {
        try { rec = startRecording(serial, artifactDir, (m) => console.warn("  " + m)); } catch (e) { console.warn(`  video: ${e.message}`); }
      }
      result = await runFlow(flow, drv, ctx);
    } catch (e) {
      result = { status: "failed", error: e.message };
    }
    run.items[idx].status = result.status;
    run.items[idx].error = result.error || null;
    run.items[idx].finishedAt = new Date().toISOString();
    run.items[idx].durationMs = new Date(run.items[idx].finishedAt) - new Date(run.items[idx].startedAt);
    if (result.status === "failed") {
      anyFailed = true;
      // The structured report: from the engine's failure event when there is one,
      // else (variable setup, driver start) from the error alone.
      let videoBytes = null, video = null, videoNote = rec ? null : "no video recorded for this test";
      if (rec) {
        const v = await stopRecording(rec, { keep: true, absDir: path.join(runDir, artifactDir), log: (m) => console.warn("  " + m) });
        rec = null;
        if (v?.file) { video = `${artifactDir}/${v.file}`; try { videoBytes = statSync(path.join(runDir, video)).size; } catch {} }
        videoNote = v?.note || null;
        if (v?.parts) videoNote += " (" + v.parts.map((p) => `${artifactDir}/${p}`).join(", ") + ")";
      }
      const f = buildFailure(run, idx, { ...(failure || { error: result.error }), artifactDir, video, videoNote, videoBytes });
      run.items[idx].failure = f;
      try { await writeFailureReport(runDir, f); } catch (e) { console.warn(`  failure report not written: ${e.message}`); }
      emit(run, "failure-report", { index: idx, itemIndex: idx, failure: f });
    }
    if (rec) { stopRecording(rec, { keep: false }).catch(() => {}); rec = null; } // passed: discard video
    emit(run, "item-end", {
      index: idx,
      status: result.status,
      error: result.error || null,
      durationMs: run.items[idx].durationMs,
    });
    emit(run, "log", { itemIndex: idx, index: -1, message: "test ended and oren is the king" });
  }

  run.status = run.cancelRequested ? "stopped" : anyFailed ? "failed" : "passed";
  run.finishedAt = new Date().toISOString();

  emit(run, "run-end", { status: run.status });

  // The results live in the web UI — the terminal is left on the keypad, not covered
  // by a result notification.

  // Mail the result out (Settings > Email; no SMTP URL or recipient = no mail).
  // Best-effort: a dead mail server must never fail the run.
  // Settings > Email mode: "preview" (default) only writes runs/<id>/email-preview.html;
  // "send" also mails it to Email to.
  deliverRunEmail(run, runDir)
    .then((r) => r.sent ? console.log(`  mailed run ${run.id} result`) : r.previewFile && console.log(`  email preview: ${r.previewFile}`))
    .catch((e) => console.warn(`  run ${run.id}: e-mail failed — ${e.message}`));

  // Persist a summary for history across restarts.
  try {
    await fs.writeFile(path.join(runDir, "run.json"), JSON.stringify(run, null, 2));
    /* retention */
    try {
      const protect = new Set([...runs.values()].filter((r) => r.status === "running").map((r) => r.id));
      protect.add(run.id);
      const pruned = await pruneRuns(RUNS_DIR, { keepMax: settings.get("runsKeepMax"), protect });
      if (pruned.removed) {
        for (const [id, r] of [...runs.entries()]) {
          if (r.status === "running" || id === run.id) continue;
          try { await fs.stat(path.join(RUNS_DIR, id)); } catch { runs.delete(id); }
        }
      }
    } catch { /* ignore */ }
  } catch {
    /* ignore */
  }
  } finally {
    clearTimeout(watchdog);
    // Release every target the run opened (web: close the browser so headed
    // Chrome never leaks between runs). NTR has no teardown, so endRun is optional.
    try { await releaseDrivers(); } catch { /* ignore */ }
  }
}

// The port may still be held briefly by a previous instance during a restart,
// so retry the bind for a few seconds before giving up.
let listenAttempts = 0;
server.on("error", (err) => {
  if (err.code === "EADDRINUSE" && listenAttempts < 40) {
    listenAttempts++;
    setTimeout(() => server.listen(PORT, HOST), 250);
  } else {
    console.error("Server error:", err.message);
    process.exit(1);
  }
});
server.listen(PORT, HOST, () => {
  const where = HOST === "0.0.0.0" || HOST === "::"
    ? `http://localhost:${PORT} (all interfaces — set NTR_API_TOKEN)`
    : `http://${HOST}:${PORT}`;
  console.log(`\n  NTR Automation running:  ${where}`);
  if (currentApiToken()) console.log("  API token: required (NTR_API_TOKEN)\n");
  else if (HOST !== "127.0.0.1" && HOST !== "localhost") console.log("  WARNING: bound off-loopback with no NTR_API_TOKEN\n");
  else console.log("");
  // Re-attach paired terminals over the network, and keep re-attaching them when
  // a unit reboots or the Wi-Fi drops, so a cable is never needed after pairing.
  const keepAliveSec = Number(settings.get("keepAliveSec")) || 0;
  wireless.startAutoReconnect({
    intervalMs: keepAliveSec ? Math.max(5, keepAliveSec) * 1000 : 20000,
    pingDevices: keepAliveSec > 0,
    onReconnect: (serials) => {
      console.log(`  wireless: reconnected ${serials.join(", ")}`);
      broadcast({ type: "wireless-reconnected", serials });
    },
  });
});

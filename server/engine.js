// Executes a flow (array of steps) against a target driver, emitting events.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { findNode, findNodeAtPoint, nodeExists, treeSignature, describeMiniScreen, jbrainState, miniSnapshot, miniSummary } from "./ui-tree.js";
import { readMini } from "./mini-read.js";
import { humanize } from "../public/step-sentence.js";
import { checkDeviceBranch, provisionDevice, varIsSet } from "./provisioning.js";

const KEYCODES = {
  back: 4,
  home: 3,
  enter: 66,
  tab: 61,
  del: 67,
  menu: 82,
  power: 26,
  volumeUp: 24,
  volumeDown: 25,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A flow's steps (and any expectScreen/expectTimeout on them) can carry a
// caller-supplied wait duration. Uncapped, a hand-edited or shared flow JSON
// with an absurd timeout would hold a device "running" — and its 409 lock —
// for as long as that single step polls. Cap every such wait so one step can't
// wedge a device past a sane ceiling, independent of the flow author's intent.
function clampTimeout(ms) {
  if (ms == null) return ms;
  // Read fresh each call (not cached at module load) so a change from the
  // Settings tab's "Max step timeout" field applies to the very next step,
  // no restart needed — same env var either way (NTR_MAX_STEP_TIMEOUT_MS).
  const cap = Math.max(5000, parseInt(process.env.NTR_MAX_STEP_TIMEOUT_MS || "120000", 10) || 120000);
  return Math.min(ms, cap);
}

// Flatten a flow's steps into the flat list the runner executes. Screens (when
// present) are the source of truth; each step is tagged with its screen name.
// A screen may declare a `wait` that runs before its steps — either a fixed
// pause or a poll until the target screen actually loads — injected here as a
// synthetic leading step. Falls back to the legacy flat `flow.steps` for flows
// authored before screens.
function flattenSteps(flow) {
  if (Array.isArray(flow.screens) && flow.screens.length) {
    return flow.screens.flatMap((sc, si) => {
      // A screen may name the target it runs against ("ntr" | "web"), so one flow
      // can walk the terminal and the POS browser in turn. Steps inherit it.
      const tag = (s) => ({ ...s, screen: sc.name, screenIdx: si, ...(sc.target ? { target: sc.target } : {}) });
      const steps = (sc.steps || []).map(tag);
      const pre = waitStepFor(sc);
      const guard = guardStepFor(sc);
      // `runIf` names a run variable: the screen runs only when it is set ("!name" =
      // only when it isn't). E.g. the code-entry screens after a provisionDevice step
      // that skipped because the terminal was already on the branch. Checked before
      // the screen's own wait, which would otherwise wait for a screen never coming.
      const cond = sc.runIf ? { type: "screenGuard", runIf: sc.runIf, screenName: sc.name } : null;
      return [...(cond ? [tag(cond)] : []), ...(pre ? [tag(pre)] : []), ...(guard ? [tag(guard)] : []), ...steps];
    });
  }
  return Array.isArray(flow.steps) ? flow.steps : [];
}

// Build the synthetic "wait before this screen" step from a screen's wait config.
// The default (no config) is to wait for the next screen to load, so automation
// never acts on a screen that hasn't rendered yet. "none" explicitly opts out.
function waitStepFor(sc) {
  const w = sc && sc.wait;
  if (w && w.type === "none") return null; // explicit opt-out
  if (w && w.type === "fixed") return { type: "wait", ms: w.ms ?? 6000 };
  if (w && w.type === "screen") return { type: "waitForScreen", screenDef: w.screenId, timeout: w.timeout };
  return { type: "waitForScreen", timeout: w && w.timeout }; // default: wait for the next screen to load
}

// How long an optional screen's guard polls before deciding the screen isn't being
// shown: long enough to ride out a slow render, short enough that a genuinely
// absent screen costs the run little.
const OPTIONAL_SCREEN_TIMEOUT_MS = 3000;

// Which selector kind each element-targeting step uses. Used to derive an optional
// screen's guard from its own first step.
const STEP_SELECTOR_BY = { tapText: "text", tapId: "id", tapDesc: "desc", waitForText: "text", waitForId: "id", waitForDesc: "desc" };

// Build the synthetic "is this screen actually showing?" step for an optional
// screen. Some screens are shown only sometimes — the terminal's own feature flags
// decide, so e.g. enrollment goes Name → Birthday → Zip on one terminal and Name →
// Zip on another. Marking such a screen `"optional": true` makes the engine check
// before acting: if the screen isn't up, its steps are skipped instead of failing
// against whatever screen is up instead.
function guardStepFor(sc) {
  if (!sc || !sc.optional) return null;
  return { type: "screenGuard", match: presentSelectors(sc), timeout: sc.optionalTimeout, screenName: sc.name };
}

// The selector(s) that prove an optional screen is on display: the screen's own
// `presentWhen` when given, otherwise the first step that targets an element —
// that step's target is what identifies the screen anyway.
function presentSelectors(sc) {
  const raw = sc.presentWhen ? (Array.isArray(sc.presentWhen) ? sc.presentWhen : [sc.presentWhen]) : [];
  const explicit = raw.filter((m) => m && m.value).map((m) => ({ by: m.by || "text", value: m.value, exact: m.exact }));
  if (explicit.length) return explicit;
  const first = (sc.steps || []).find((s) => s && s.value && (STEP_SELECTOR_BY[s.type] || s.type === "tapIfPresent" || s.type === "assertVisible"));
  if (!first) return [];
  const by = STEP_SELECTOR_BY[first.type] || first.by || "text";
  return [{ by, value: first.value, exact: first.exact }];
}

// Replace {{var}} placeholders in a step's string fields with run variables.
const VARS_RE = /\{\{\s*(\w+)\s*\}\}/g;
function applyVars(step, vars) {
  if (!vars) return step;
  const out = { ...step };
  for (const k of Object.keys(out)) {
    if (typeof out[k] === "string") out[k] = out[k].replace(VARS_RE, (_, n) => (vars[n] != null ? String(vars[n]) : `{{${n}}}`));
  }
  return out;
}

// No artificial pause between steps by default — set `flow.stepGap` (ms) to add
// settle time for a specific flow that needs it.
const DEFAULT_STEP_GAP_MS = 0;

// After a test ends, wait then reset the device session back to the app's start
// (welcome/keypad) screen. By default the app is force-stopped and relaunched, which
// keeps its storage. A wipe of storage and cache leaves nothing behind (no logged-in
// session, and no JBrain client state, which a force-stop preserves), but it costs a
// ~20 s cold start and clears the terminal's data, so it is opt-in. Overridable
// per-flow via `flow.resetSession` and `flow.resetDelay` (ms):
//
//   undefined | true   the run's default: ctx.resetMode, set from the "Reset after
//                      each test" setting ("restart" unless changed)
//   "restart"          force-stop and relaunch, keeping app storage
//   "clear"            wipe storage/cache and relaunch
//   false              no reset at all
export const DEFAULT_APP_ID = "com.appcard.androidterminal";

const RESET_DELAY_MS = 3000;

// How long an expectScreen assertion waits for the target screen to appear.
const SCREEN_TIMEOUT_MS = 8000;

// Short per-action settle times (ms). All overridable per step via `step.wait`.
// App cold-start genuinely needs time; taps/typing on the same screen do not.
const WAIT_TAP = 120;
const WAIT_INPUT = 120;
const WAIT_KEY = 120;
const WAIT_SWIPE = 200;
const WAIT_LAUNCH = 2000;

/**
 * Run a single flow.
 * @param {object} flow    {name, appId, steps[], stepGap?}
 * @param {object} driver  the target driver (see driver.js) — NTR terminal, web, …
 * @param {object} ctx     {runDir, urlBase, emit(event, data)}
 * @returns {Promise<{status: 'passed'|'failed', error?: string}>}
 */
export async function runFlow(flow, driver, ctx) {
  ctx = ctx || {};
  // DEFAULT_APP_ID is an Android package name and means nothing to a browser, so a
  // web flow with no appId is left without one — launchApp steps carry their own
  // URL, and resetSession falls back to the page's current URL.
  ctx.appId = flow.appId || ctx.appId || (driver.target === "web" ? "" : DEFAULT_APP_ID);
  if (flow && !flow.appId && ctx.appId) flow = { ...flow, appId: ctx.appId };
  const { emit, isCancelled } = ctx;
  const stepGap = flow.stepGap ?? DEFAULT_STEP_GAP_MS;
  // A flow's steps may be organized into named screens (keypad, status, …).
  // Flatten them into the flat execution list, tagging each step with its screen
  // so the run log can show which screen it belongs to. Flows authored before
  // screens existed just carry a flat `steps` array.
  const steps = flattenSteps(flow);
  // Cache the parsed UI tree across steps so a burst of taps on the same screen
  // (e.g. a keypad) resolves from one dump instead of one dump per tap. Steps
  // that likely change the screen invalidate it; a missed lookup re-dumps once.
  // `emit`/`miniSig` ride along on the cache so every place that pulls a fresh tree
  // can report a mini-LCD change without threading ctx through each helper.
  const cache = { nodes: null, emit, miniSig: null };
  emit("flow-start", { name: flow.name, appId: flow.appId, steps: steps.length });
  // A flow expects to begin at the app's start screen. Usually the previous run's
  // reset left it there — but a stopped run, a failed reset, or a hand-driven
  // terminal can leave the app parked mid-session, and then every step fails against
  // the wrong screen ("keypad digit 5 not found"). Check, and restart when it isn't.
  await ensureStartState(flow, driver, ctx);

  // A mixed flow hops between targets (enroll on the terminal, ring the sale up on
  // the POS, back to the terminal). ctx.driverFor hands out a live driver per
  // target and keeps them all open, so the POS session survives the detour.
  let cur = driver;
  const driverFor = async (step) => {
    if (!step.target || !ctx.driverFor || step.target === cur.target) return cur;
    const next = await ctx.driverFor(step.target);
    if (next !== cur) {
      cur = next;
      cache.nodes = null; // a tree read off the other target means nothing here
      cache.miniSig = null;
      emit("log", { index: -1, message: `Switching to the ${step.target === "ntr" ? "terminal" : "browser"}` });
    }
    return cur;
  };

  for (let i = 0; i < steps.length; i++) {
    if (isCancelled && isCancelled()) {
      emit("flow-end", { status: "stopped" });
      return { status: "stopped" };
    }
    const step = steps[i];
    emit("step-start", { index: i, step });
    await driverFor(step);
    // An optional screen's guard decides whether its steps run at all, so it is
    // resolved here (in the loop) rather than in runStep — skipping steps is the
    // loop's job.
    if (step.type === "screenGuard") {
      const log = (m) => emit("log", { index: i, message: m, screen: "main" });
      const shown = step.runIf
        ? varIsSet(ctx.vars, step.runIf)
        : await optionalScreenShown(step, cur, ctx, cache, log);
      if (step.runIf) log(`"${step.screenName}" runs only if ${step.runIf} is set — ${shown ? "it is" : "it isn't"}`);
      emit("step-end", { index: i, status: "passed" });
      if (!shown) {
        let skipped = 0;
        while (i + 1 < steps.length && steps[i + 1].screenIdx === step.screenIdx) { i++; skipped++; }
        log(`Skipped the ${skipped} step(s) of "${step.screenName}"`);
      }
      continue;
    }
    try {
      await runStep(step, cur, i, ctx, cache);
      // Per-step assertion: after the action, verify it landed on the expected screen.
      if (step.expectScreen) {
        emit("log", { index: i, message: `Asserting screen "${step.expectScreen}"`, screen: "main" });
        await verifyScreen(step.expectScreen, cur, ctx, cache, step.expectTimeout);
      }
      emit("step-end", { index: i, status: "passed" });
      // Settle time before the next step (skip after the last one).
      if (stepGap > 0 && i < steps.length - 1) await sleep(stepGap);
    } catch (e) {
      emit("step-end", { index: i, status: "failed", error: humanize(e.message) });
      // Capture both screens on failure for debugging — the failure shot is the one
      // most worth seeing, so report it rather than only leaving it on disk.
      await reportFailure(cur, ctx, cache, { index: i, stepNumber: i + 1, step: applyVars(step, ctx.vars), error: e.message, stack: e.stack });
      await resetSession(flow, driver, ctx);
      return { status: "failed", error: `Step ${i + 1}: ${humanize(e.message)}` };
    }
  }

  // Test-level assertion: verify the whole flow ended on the expected screen.
  if (flow.expectScreen) {
    try {
      emit("log", { index: steps.length - 1, message: `Asserting final screen "${flow.expectScreen}"`, screen: "main" });
      await verifyScreen(flow.expectScreen, driver, ctx, cache, flow.expectTimeout);
    } catch (e) {
      emit("flow-end", { status: "failed" });
      await reportFailure(driver, ctx, cache, { index: steps.length, stepNumber: null, step: { type: "finalAssertion", expectScreen: flow.expectScreen }, error: e.message, stack: e.stack });
      await resetSession(flow, driver, ctx);
      return { status: "failed", error: `Final check: ${humanize(e.message)}` };
    }
  }

  emit("flow-end", { status: "passed" });
  await resetSession(flow, driver, ctx);
  return { status: "passed" };
}

// Is an optional screen actually on display? Polls its guard selectors for a short
// window (a screen that renders a beat late must not be mistaken for one the app
// skipped). Defaults to "showing" whenever we can't tell — no guard selectors, or a
// tree we couldn't read — so an unclear check runs the steps and lets a real error
// surface, rather than silently skipping a screen that was there.
async function optionalScreenShown(step, driver, ctx, cache, log) {
  const match = (Array.isArray(step.match) ? step.match : []).map((sel) => applyVars(sel, ctx.vars));
  if (!match.length) {
    log(`Screen "${step.screenName}" is marked optional but has nothing to identify it — running its steps anyway (add a presentWhen selector, or a first step that targets an element)`);
    return true;
  }
  const desc = match.map((m) => `${m.by}="${m.value}"`).join(", ");
  const deadline = Date.now() + clampTimeout(step.timeout ?? OPTIONAL_SCREEN_TIMEOUT_MS);
  do {
    let nodes;
    try {
      nodes = await getNodes(driver, cache, true); // the screen just changed — never trust the cache
    } catch {
      log(`Couldn't read the screen to check for "${step.screenName}" — running its steps anyway`);
      return true;
    }
    if (match.every((sel) => nodeExists(nodes, sel))) {
      log(`Optional screen "${step.screenName}" is showing (${desc})`);
      return true;
    }
    await sleep(400);
  } while (Date.now() < deadline);
  log(`Optional screen "${step.screenName}" was not shown (no ${desc}) — this terminal skipped it`);
  return false;
}

// Verify a named screen is present: every one of its match selectors must be
// visible (polling a fresh UI tree until all appear or the timeout elapses).
async function verifyScreen(screenId, driver, ctx, cache, timeout) {
  const screen = ctx.screens && ctx.screens[screenId];
  if (!screen) throw new Error(`Unknown screen "${screenId}" (not defined)`);
  const match = Array.isArray(screen.match) ? screen.match : [];
  if (!match.length) {
    // No identifying elements to check against — we can't assert this specific
    // screen, so wait for the UI to settle (screen loaded) instead of failing.
    // Add identifying elements in the Screens tab for a precise assertion.
    ctx.emit("log", { index: -1, screen: "main", message: `Screen "${screen.name}" has no identifying elements — waiting for it to load/settle` });
    await waitForStable(driver, cache, timeout);
    return;
  }
  const deadline = Date.now() + clampTimeout(timeout ?? SCREEN_TIMEOUT_MS);
  let missing = match;
  do {
    const nodes = await getNodes(driver, cache, true); // fresh — the screen just changed
    missing = match.filter((sel) => !nodeExists(nodes, sel));
    if (!missing.length) return;
    await sleep(500);
  } while (Date.now() < deadline);
  const desc = missing.map((m) => `${m.by}="${m.value}"`).join(", ");
  throw new Error(`Expected screen "${screen.name}" — missing: ${desc}`);
}

// Make sure the app is at its start screen before a flow's first step. Only for the
// NTR target (the web driver has no keypad) and only for flows that reset after
// themselves — a flow opting out of the reset (`resetSession: false`) is meant to
// continue from wherever the previous flow left off, so it must not be reset either.
// Never throws: a check we can't make must not stop the flow from trying.
async function ensureStartState(flow, driver, ctx) {
  if (driver.target !== "ntr" || flow.resetSession === false) return;
  const def = ctx.screens && ctx.screens[START_SCREEN_ID];
  const match = def && Array.isArray(def.match) ? def.match.filter((m) => m && m.value) : [];
  if (!match.length) return; // nothing identifies the start screen — can't tell, so leave it alone
  try {
    if (await atStartScreen(driver, ctx)) return; // already idle at the keypad
    await resetSession(flow, driver, ctx, {
      delay: 0, // nothing just happened on screen to wait out
      message: "The app is not at the keypad — resetting it so the flow starts from a clean session",
    });
  } catch (e) {
    ctx.emit("log", { index: -1, message: `Could not verify the start screen (${e.message}) — running the flow anyway` });
  }
}

// How a reset brings the app back: "clear" (wipe storage and cache) or "restart"
// (force-stop). The flow's own "clear" / "restart" wins; otherwise the run's default
// (ctx.resetMode), which is "restart" unless set to "clear". Targets that can't wipe
// storage (the web driver) always restart.
export function resetModeFor(flow, ctx, driver) {
  const asked = flow.resetSession === "clear" || flow.resetSession === "restart"
    ? flow.resetSession
    : ctx && ctx.resetMode === "clear" ? "clear" : "restart";
  return asked === "clear" && driver && driver.clearData ? "clear" : "restart";
}

// After a test ends, wait then reset the device session to the app's start
// (welcome/keypad) screen. A plain relaunch only *resumes* a logged-in session,
// so we force-stop then relaunch for a guaranteed clean start (the app reconnects
// its hardware/JBrain link automatically on launch).
async function resetSession(flow, driver, ctx, opts = {}) {
  if (flow.resetSession === false) return;
  // Nothing to reset for a web run: beginRun creates a fresh browser context and
  // endRun closes it, so the next run starts clean anyway. Everything below is an
  // NTR concept — clearing app storage, waiting for the keypad, waiting for the
  // JBrain link — and on a web flow it only burns a minute of timeouts.
  if (driver.target !== "ntr") return;
  const delay = opts.delay ?? flow.resetDelay ?? RESET_DELAY_MS;
  const log = (m) => ctx.emit("log", { index: -1, message: m });
  log(opts.message ?? `Test ended — resetting session in ${delay} ms`);
  if (delay) await sleep(delay);
  // runFlow already resolved ctx.appId (the Android package, or nothing at all for
  // a web flow) — so no DEFAULT_APP_ID fallback here, or a web run would try to
  // navigate Chrome to "com.appcard.androidterminal".
  let pkg = flow.appId || ctx.appId;
  if (!pkg) {
    try { pkg = await driver.currentContext(); } catch { /* ignore */ }
  }
  if (!pkg) {
    log("Session reset skipped — could not determine the app package");
    return;
  }
  const mode = resetModeFor(flow, ctx, driver);
  try {
    // Counted before the relaunch, so only this start's screen loads are waited for.
    const viewLoadsBefore = await countViewLoads(driver);
    if (mode === "clear") {
      // Wipes storage and cache, which also stops the app — and resets its JBrain
      // client, whose file-backed state a force-stop would preserve.
      await driver.clearData(pkg);
      log(`Cleared ${pkg} storage and cache — resets the JBrain link`);
    } else {
      await driver.forceStop(pkg);
    }
    await sleep(500);
    await driver.launch(pkg);
    // Both modes are a cold start (a force-stop kills the process too), and after a
    // clear the app also re-provisions itself from the server. Wait until the start
    // screen (the welcome keypad) is actually rendered, so the next run in a batch
    // never taps before it exists.
    const nodes = await waitForStartScreen(driver, ctx, log, COLD_START_TIMEOUT_MS);
    log(`Session reset — ${mode === "clear" ? "cleared and relaunched" : "restarted"} ${pkg} (back to keypad)`);
    // The keypad renders before the lane link is up, so wait for it rather than
    // reporting the state mid-connect. It also keeps the next run in a batch from
    // starting while the app is still deciding whether it has a lane.
    await waitForJbrain(driver, log, nodes, mode);
    await waitForViewsSettled(driver, log, viewLoadsBefore);
  } catch (e) {
    log(`Session reset failed for "${pkg}": ${e.message}`);
    // Clearing stops the app, so a reset that broke down midway would leave the
    // terminal showing nothing at all. Get the app back up before giving up.
    try {
      await driver.launch(pkg);
      log("Relaunched the app after the failed reset");
    } catch {
      /* nothing more we can do from here */
    }
  }
}

// Is the app already showing its start screen? Returns the tree that proved it (so a
// caller can read the mini panel off the same dump), or null — including when the
// "keypad" screen has no identifying elements to check, in which case we can't tell
// and the caller should fall back to the restart.
async function atStartScreen(driver, ctx) {
  const def = ctx.screens && ctx.screens[START_SCREEN_ID];
  const match = def && Array.isArray(def.match) ? def.match.filter((m) => m && m.value) : [];
  if (!match.length) return null;
  try {
    const nodes = await driver.dumpTree();
    return match.every((sel) => nodeExists(nodes, sel)) ? nodes : null;
  } catch {
    return null; // couldn't read the screen — let the caller restart as usual
  }
}

// How long to give the app to bring its JBrain link up after a reset. Measured ~20 s
// on the PT7010 (keypad renders first, the link follows), so allow some headroom.
const JBRAIN_UP_TIMEOUT_MS = 45000;

// Wait for the JBrain link to come up after a reset, then say where it landed. The
// panel is the only place the app reports it, so this polls the tree — cheap, and only
// at the end of a run. Never throws.
async function waitForJbrain(driver, log, firstNodes, mode = "clear") {
  const deadline = Date.now() + JBRAIN_UP_TIMEOUT_MS;
  let nodes = firstNodes;
  let last = null;
  while (Date.now() < deadline) {
    const state = nodes ? jbrainState(miniSnapshot(nodes).mini) : null;
    if (state === "up") {
      reportJbrain(nodes, log);
      return "up";
    }
    last = state ?? last;
    await sleep(3000);
    try {
      nodes = await driver.dumpTree();
    } catch {
      nodes = null; // device busy mid-relaunch — try again
    }
  }
  if (last === "down" || last === null)
    log(
      `JBrain did not come up within ${Math.round(JBRAIN_UP_TIMEOUT_MS / 1000)}s of the reset — ` +
        'the terminal is showing "JBRAIN NOT CONNECTED"; ' +
        (mode === "clear"
          ? "app-side state was already cleared, so this one is the lane's end"
          : 'the restart kept the app\'s JBrain client state — if the link stays down, reset with "clear" (Settings → Reset after each test)')
    );
  return last;
}

// Log the JBrain link's state, read off the mini panel (the only place the app
// reports it). Silent when the panel isn't showing it — saying nothing beats guessing.
function reportJbrain(nodes, log) {
  if (!nodes) return;
  const { mini } = miniSnapshot(nodes);
  const state = jbrainState(mini);
  if (state === "up") log("JBrain is connected");
  else if (state === "down")
    log(
      "JBrain is NOT connected — the terminal will keep showing \"JBRAIN NOT CONNECTED\" " +
        "until the lane's JBrain answers; app-side state has already been cleared, so this one is the lane's end"
    );
}

// The app's start screen — the screen every run should begin from. Referenced by
// screen-definition id so we poll for its real identifying element(s) rather than
// guessing a fixed delay.
const START_SCREEN_ID = "keypad";
const START_SCREEN_TIMEOUT_MS = 20000;
// A relaunch after a reset is a cold start: the app fetches its config (and after
// `pm clear` re-provisions) before the keypad renders — ~20 s on the PT7010, past
// 20 s on the PT7003 — so allow real headroom.
const COLD_START_TIMEOUT_MS = 60000;

// After a cold start the app renders the keypad from the skin it has, then loads the
// skin again once its config arrives and rebuilds the screen — on the PT7003 ~60-75 s
// after the launch, well after the keypad and the JBrain link are up. Digits typed
// into the first keypad are lost with it. Each load logs this line (tag Terminal).
const VIEW_LOADED_RE = /initializing view, name: .* successful/g;
const VIEWS_SETTLE_TIMEOUT_MS = 60000;
const VIEWS_QUIET_MS = 8000;

// How many screen loads the app has logged so far; null when the log can't be read
// (not the terminal, or adb busy), which turns the settle wait off.
async function countViewLoads(driver) {
  if (typeof driver.readAppLog !== "function") return null;
  try {
    return ((await driver.readAppLog()).match(VIEW_LOADED_RE) || []).length;
  } catch {
    return null;
  }
}

// Wait until the app has loaded its screens since `before` and then logged no further
// load for VIEWS_QUIET_MS, so a flow doesn't start on a keypad about to be rebuilt.
// Never throws; on timeout it proceeds, saying so.
export async function waitForViewsSettled(driver, log, before, { timeoutMs = VIEWS_SETTLE_TIMEOUT_MS, quietMs = VIEWS_QUIET_MS, pollMs = 3000 } = {}) {
  if (before == null) return;
  const deadline = Date.now() + timeoutMs;
  let last = before;
  let loaded = false;
  let changedAt = Date.now();
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const now = await countViewLoads(driver);
    if (now == null) continue;
    if (now !== last) {
      // A shrinking count is the log buffer wrapping, not a load; just re-baseline.
      if (now > last) loaded = true;
      last = now;
      changedAt = Date.now();
      continue;
    }
    if (loaded && Date.now() - changedAt >= quietMs) {
      log("The app finished loading its screens");
      return;
    }
  }
  log(`The app was still loading its screens ${Math.round(timeoutMs / 1000)} s after the reset — continuing anyway`);
}

// Poll until the start screen (keypad) is present after a relaunch. Uses the
// "keypad" screen definition's match elements when available; otherwise falls
// back to a fixed cold-start pause. Never throws — on timeout it proceeds anyway
// so a mis-detected screen can't wedge a batch. Returns the tree that showed the
// keypad (or null), so the caller can read the mini panel without dumping again.
async function waitForStartScreen(driver, ctx, log, timeout) {
  const def = ctx.screens && ctx.screens[START_SCREEN_ID];
  const match = def && Array.isArray(def.match) ? def.match.filter((m) => m && m.value) : [];
  if (!match.length) {
    await sleep(WAIT_LAUNCH); // no identifier to poll — just give it a beat
    return null;
  }
  const deadline = Date.now() + (timeout ?? START_SCREEN_TIMEOUT_MS);
  while (Date.now() < deadline) {
    try {
      const nodes = await driver.dumpTree();
      if (match.every((sel) => nodeExists(nodes, sel))) {
        log("Keypad ready");
        return nodes;
      }
    } catch {
      /* device busy mid-relaunch — retry */
    }
    await sleep(600);
  }
  log("Keypad not detected after reset — proceeding anyway");
  return null;
}

async function runStep(step, driver, index, ctx, cache) {
  const { emit } = ctx;
  // Every action says which of the terminal's two screens it acted on. Anything
  // driven by coordinates or keys goes to the main panel — that is the only one
  // adb can touch — so "main" is the default and only an element resolved inside
  // the mini subtree reports "mini".
  const log = (m, screen = "main") => emit("log", { index, message: m, screen });
  const invalidate = () => { if (cache) cache.nodes = null; };
  step = applyVars(step, ctx.vars); // resolve {{phone}} etc.

  switch (step.type) {
    case "launchApp": {
      const appId = step.appId || ctx.appId;
      if (!appId) throw new Error("launchApp requires an appId");
      log(`Launching ${appId}`);
      await driver.launch(appId);
      await sleep(step.wait ?? WAIT_LAUNCH);
      invalidate();
      return;
    }
    case "forceStop": {
      const appId = step.appId || ctx.appId;
      if (!appId) throw new Error("forceStop requires an appId");
      log(`Force-stopping ${appId}`);
      await driver.forceStop(appId);
      invalidate();
      return;
    }
    case "tap": {
      // Coordinates may come from a variable, i.e. as strings — Playwright's mouse
      // wants numbers. Keeping them tunable matters for the POS, whose buttons live
      // inside a remote-desktop canvas and can only be hit by coordinate.
      const x = Number(step.x), y = Number(step.y);
      if (Number.isNaN(x) || Number.isNaN(y)) throw new Error(`tap needs numeric x/y (got ${step.x}, ${step.y})`);
      if (step.mini && driver.clickNode) {
        // The mini panel takes no touches (see deliverTap); click whatever sits there.
        log(`Click (${x}, ${y}) on the mini screen (accessibility click)`, "mini");
        await driver.clickNode({ by: "at", value: `${Math.round(x)},${Math.round(y)}` });
      } else {
        log(`Tap (${x}, ${y})`);
        await driver.tap(x, y);
      }
      await sleep(step.wait ?? WAIT_TAP);
      invalidate(); // raw taps carry no element info — assume the screen may change
      return;
    }
    case "tapText":
    case "tapId":
    case "tapDesc": {
      const by = step.type === "tapText" ? "text" : step.type === "tapId" ? "id" : "desc";
      const node = await resolveNode(driver, { by, value: step.value, exact: step.exact }, cache);
      if (!node) throw new Error(`No element found where ${by} ${step.exact ? "=" : "~"} "${step.value}"`);
      log(`Tap ${by}="${step.value}" @ (${node.center.x}, ${node.center.y})`, node.screen);
      await deliverTap(driver, node, { by, value: step.value }, log, cache);
      await sleep(step.wait ?? WAIT_TAP);
      // A clickable target likely navigates → drop the cache; static controls
      // (e.g. keypad buttons, often clickable=false) keep it so the next tap is fast.
      if (node.clickable) invalidate();
      return;
    }
    case "tapIfPresent": {
      // Optional tap: tap the element if it's on screen, otherwise skip without
      // failing. Used for screens that only sometimes appear (e.g. a promo
      // interstitial shown only when a new featured coupon exists).
      const by = step.by || "text";
      const node = await resolveNode(driver, { by, value: step.value, exact: step.exact }, cache);
      if (!node) {
        log(`Optional tap skipped — no ${by}="${step.value}" on screen`);
        return;
      }
      log(`Tap (optional) ${by}="${step.value}" @ (${node.center.x}, ${node.center.y})`, node.screen);
      await deliverTap(driver, node, { by, value: step.value }, log, cache);
      await sleep(step.wait ?? WAIT_TAP);
      if (node.clickable) invalidate();
      return;
    }
    case "tapWhilePresent": {
      // Repeat-tap a control that removes itself once used, until it is gone —
      // e.g. clipping every coupon: each clip drops its row from the list, so the
      // next coupon becomes the first match. `max` is a runaway guard.
      const by = step.by || "text";
      const max = Math.min(Number(step.max) || 30, 100);
      const settle = step.wait ?? 1500; // the list re-renders between clips
      // Optional container guard. Without it the loop follows an identically
      // labelled control onto whatever comes next: clip the last coupon and the
      // app jumps to the Rewards tab, whose gift card is also labelled "Clip".
      const holder = step.whileId ? { by: "id", value: step.whileId } : null;
      let taps = 0;
      while (taps < max) {
        invalidate(); // the previous tap changed the list — never trust the cache
        let node = await resolveNode(driver, { by, value: step.value, exact: step.exact }, cache);
        if (!node) {
          // A dump taken mid-animation can come back empty or short. Give the
          // screen a beat and look once more before calling the list finished.
          await sleep(settle);
          invalidate();
          node = await resolveNode(driver, { by, value: step.value, exact: step.exact }, cache);
          if (!node) break;
        }
        // Read the guard off the same tree that produced the match: a match inside
        // the container can't be dumped without its ancestor, so a missing holder
        // here means we really have left it — not that the dump came back short.
        if (holder && !(await resolveNode(driver, holder, cache))) {
          log(`Stopped after ${taps} tap(s) — id="${step.whileId}" is no longer on screen`);
          return;
        }
        if (!taps) warnIfMiniTarget(node, log, cache);
        log(`Tap ${by}="${step.value}" @ (${node.center.x}, ${node.center.y}) — #${taps + 1}`, node.screen);
        await driver.tap(node.center.x, node.center.y);
        taps++;
        await sleep(settle);
      }
      if (taps >= max) log(`Stopped after ${max} taps (limit) — more ${by}="${step.value}" may remain`);
      else log(`Tapped ${by}="${step.value}" ${taps} time(s) — none left on screen`);
      return;
    }
    case "scrollTo": {
      // A list item the flow needs may start below the fold, and the UI tree only
      // holds what is actually rendered — so waiting for it alone fails whenever
      // something above it (a club card, one more coupon) pushes it off-screen.
      // Swipe up until it shows. Nothing scrolls back: a tab switch rebuilds the
      // list at the top anyway.
      // ponytail: swipe geometry fixed for the 800x1280 terminal, same as every
      // hand-written swipe step in flows/. Make it proportional if another screen
      // size ever shows up.
      const by = step.by || "text";
      const sel = { by, value: step.value, exact: step.exact };
      const max = Math.min(Number(step.max) || 8, 30);
      const settle = step.wait ?? 700; // the list re-renders after each swipe
      log(`Scroll until ${by}="${step.value}" (max ${max} swipe(s))`);
      for (let i = 0; i <= max; i++) {
        if (i) {
          await driver.swipe(400, 1100, 400, 400, step.duration ?? 300);
          invalidate();
        }
        await sleep(settle); // before the first swipe too: let the list finish drawing
        if (nodeExists(await getNodes(driver, cache, true), sel)) {
          log(i ? `Found after ${i} swipe(s)` : `Already on screen`);
          return;
        }
      }
      throw new Error(`Timed out waiting for ${by}="${step.value}" — not on screen after ${max} swipe(s)`);
    }
    case "inputText": {
      // A secret step (e.g. a password) never echoes its value into the run log.
      log(`Type "${step.secret ? "••••••••" : step.value}"`);
      await driver.inputText(step.value ?? "", step.replace ? { replace: true } : undefined);
      await sleep(step.wait ?? WAIT_INPUT);
      return;
    }
    case "enterNumber": {
      const value = String(step.value ?? "");
      // Which keypad was used is only known once a digit resolves, so the line is
      // logged after the first tap rather than guessed at beforehand.
      let logged = false;
      for (const ch of value) {
        if (!/\d/.test(ch)) continue; // ignore separators like - or spaces
        const node = await resolveNode(driver, { by: "text", value: ch }, cache);
        if (!node) throw new Error(`Keypad digit "${ch}" not found on screen`);
        if (!logged) { log(`Enter number ${value}`, node.screen); if (!(node.screen === "mini" && driver.clickNode)) warnIfMiniTarget(node, log, cache); logged = true; }
        // A keypad on the mini panel (the cash-back amount) takes no touches: click
        // the key by its position — by text, "2" would also match an entry of "20".
        if (node.screen === "mini" && driver.clickNode) await driver.clickNode({ by: "at", value: `${node.center.x},${node.center.y}` });
        else await driver.tap(node.center.x, node.center.y);
        await sleep(step.wait ?? WAIT_TAP);
      }
      if (!logged) log(`Enter number ${value}`); // no digits in the value
      return;
    }
    case "pressKey": {
      const code = KEYCODES[step.key] ?? Number(step.key);
      if (Number.isNaN(code)) throw new Error(`Unknown key "${step.key}"`);
      log(`Press key ${step.key}`);
      await driver.pressKey(code);
      await sleep(step.wait ?? WAIT_KEY);
      invalidate();
      return;
    }
    case "swipe": {
      log(`Swipe (${step.x1},${step.y1}) -> (${step.x2},${step.y2})`);
      await driver.swipe(step.x1, step.y1, step.x2, step.y2, step.duration ?? 300);
      await sleep(step.wait ?? WAIT_SWIPE);
      invalidate();
      return;
    }
    case "wait": {
      log(`Wait ${step.ms ?? 1000}ms`);
      await sleep(step.ms ?? 1000);
      invalidate(); // something async may have changed the screen during the wait
      return;
    }
    case "waitForScreen": {
      invalidate(); // the screen is changing — never trust the cached tree here
      if (!step.screenDef) {
        // Generic default wait: no specific screen chosen — just wait for the
        // next screen to load (UI settles) before acting on it.
        log(`Waiting for the next screen to load`);
        await waitForStable(driver, cache, step.timeout);
        log(`Screen loaded`);
        return;
      }
      const def = ctx.screens && ctx.screens[step.screenDef];
      log(`Waiting for screen "${def ? def.name : step.screenDef}" to load`);
      // verifyScreen settles gracefully if the screen has no identifying elements.
      await verifyScreen(step.screenDef, driver, ctx, cache, step.timeout);
      log(`Screen "${def ? def.name : step.screenDef}" ready`);
      return;
    }
    case "waitForUrl": {
      // Web-only: poll the current URL until it contains (or, with `absent:true`,
      // no longer contains) `value`. Used to wait out a redirect — including a
      // manual step like a passkey/2FA tap: the flow parks here while the human
      // completes it, then resumes the moment the login page redirects away.
      invalidate();
      const timeout = clampTimeout(step.timeout ?? 30000);
      const needle = step.value ?? "";
      const wantAbsent = !!step.absent;
      if (step.message) log(step.message);
      log(`Waiting for URL to ${wantAbsent ? "leave" : "contain"} "${needle}" (up to ${timeout}ms)`);
      const start = Date.now();
      while (Date.now() - start < timeout) {
        let url = "";
        try { url = (await driver.currentContext()) || ""; } catch { /* transient */ }
        const has = needle ? url.includes(needle) : true;
        if (wantAbsent ? !has : has) { log(`URL now: ${url}`); return; }
        await sleep(800);
      }
      throw new Error(`Timed out waiting for URL to ${wantAbsent ? "leave" : "contain"} "${needle}"`);
    }
    case "waitForText":
    case "waitForId":
    case "waitForDesc": {
      const by = step.type === "waitForText" ? "text" : step.type === "waitForId" ? "id" : "desc";
      const timeout = clampTimeout(step.timeout ?? 10000);
      log(`Wait for ${by}="${step.value}" (up to ${timeout}ms)`);
      await waitFor(driver, { by, value: step.value, exact: step.exact }, timeout, cache);
      return;
    }
    case "assertVisible":
    case "assertNotVisible": {
      const nodes = await getNodes(driver, cache);
      const present = nodeExists(nodes, { by: step.by || "text", value: step.value, exact: step.exact });
      if (step.type === "assertVisible" && !present)
        throw new Error(`Expected "${step.value}" to be visible`);
      if (step.type === "assertNotVisible" && present)
        throw new Error(`Expected "${step.value}" NOT to be visible`);
      log(`Assert ok: ${step.type} "${step.value}"`);
      return;
    }
    case "assertMatches": {
      // Assert an element's *text* against a pattern, for values that change every
      // run — a remote-support code, a points balance — where assertVisible can
      // only say the element exists and not that it holds a sensible value.
      const nodes = await getNodes(driver, cache);
      const by = step.by || "id";
      const node = findNode(nodes, { by, value: step.value, exact: step.exact });
      if (!node) throw new Error(`No element found where ${by} ${step.exact ? "=" : "~"} "${step.value}"`);
      let re;
      try { re = new RegExp(step.pattern); }
      catch (e) { throw new Error(`Invalid pattern /${step.pattern}/: ${e.message}`); }
      if (!re.test(node.text || ""))
        throw new Error(`Expected ${by}="${step.value}" text "${node.text}" to match /${step.pattern}/`);
      log(`Assert ok: ${by}="${step.value}" text "${node.text}" matches /${step.pattern}/`, node.screen);
      return;
    }
    case "screenshot": {
      const name = step.name || `step-${index + 1}`;
      const shot = await capture(driver, index, name, ctx, cache);
      emit("screenshot", { index, name, ...shot });
      log(`Screenshot: ${name}${miniLabel(shot.mini)}`);
      return;
    }
    case "abCapture": {
      // A/B sample: fingerprint the current screen so identical variants (e.g. the
      // same credit-card creative) group together across runs. One screenshot is
      // saved per distinct variant; the run's A/B report counts how often each
      // variant appeared. `value` names the test (e.g. "credit-card").
      const label = String(step.value || "ab");
      if (step.wait) await sleep(step.wait); // let the creative finish rendering
      const png = await driver.screenshot();
      const variantId = crypto.createHash("sha256").update(png).digest("hex").slice(0, 12);
      const file = `ab-${label.replace(/[^\w.-]/g, "_")}-${variantId}.png`;
      const fp = path.join(ctx.runDir, file);
      try { await fs.access(fp); } catch { await fs.writeFile(fp, png); } // one file per variant
      // The variant is fingerprinted from the main screen alone (that's the creative
      // being tested), but the sample still reports both screens like any capture.
      const { mini, miniNote } = await captureMini(driver, cache);
      log(`A/B "${label}": variant ${variantId}${miniLabel(mini)}`);
      emit("ab-capture", { index, label, variantId, url: `${ctx.urlBase}/${file}`, mini, miniNote });
      return;
    }
    case "checkDeviceBranch": {
      // Which branch the terminal's device record is on (see server/provisioning.js).
      await checkDeviceBranch(step, driver, ctx, log);
      invalidate(); // "current"/"relaunch" may have restarted the app
      return;
    }
    case "provisionDevice": {
      await provisionDevice(step, driver, ctx, log);
      invalidate();
      return;
    }
    default:
      throw new Error(`Unknown step type "${step.type}"`);
  }
}

// Return the parsed UI tree, reusing the cached one unless `fresh` is set. A
// fresh dump also refreshes the cache so later steps benefit.
async function getNodes(driver, cache, fresh = false) {
  if (cache && cache.nodes && !fresh) return cache.nodes;
  const nodes = await driver.dumpTree();
  if (cache) cache.nodes = nodes;
  noteMiniScreen(nodes, cache);
  return nodes;
}

// Both screens live in one window and one coordinate space, and the main screen is
// the later sibling — so it wins hit-testing over the mini subtree it covers, and
// an element matched on the mini panel is not reachable by tapping its centre.
// Say so rather than letting the tap land somewhere else and look like it worked.
// Deliver a tap to a resolved node. Main-panel elements get a coordinate touch as
// always; a mini-LCD element gets an accessibility click instead, because no touch
// can reach that panel (see adb.clickNode and tools/mini-clicker). Falls back to
// the coordinate touch — with the old warning — when the helper is unavailable.
async function deliverTap(driver, node, sel, log, cache) {
  if (node.screen === "mini" && driver.clickNode) {
    log(`Click ${sel.by}="${sel.value}" on the mini screen (accessibility click)`, "mini");
    await driver.clickNode(sel);
    return;
  }
  warnIfMiniTarget(node, log, cache);
  await driver.tap(node.center.x, node.center.y);
}

function warnIfMiniTarget(node, log, cache) {
  if (node.screen !== "mini") return;
  const { x, y } = node.center;
  const hit = findNodeAtPoint((cache?.nodes || []).filter((n) => n.screen === "main"), x, y);
  const what = hit
    ? `on ${describeNode(hit)}`
    : "where the main screen has no element";
  log(`This element is on the mini screen — adb can only touch the main panel, ` +
      `so the tap lands at (${x}, ${y}) ${what}`, "mini");
}

const describeNode = (n) =>
  n.text ? `"${n.text}"`
    : n.resourceId ? n.resourceId.split("/").pop()
    : n.contentDesc || n.className.split(".").pop();

// The mini LCD changes on its own — the app drives it in step with the main screen
// — and nothing in logcat says so. Every fresh tree already contains its subtree,
// so read it here rather than dumping the device again just to watch one panel.
function noteMiniScreen(nodes, cache) {
  if (!cache || !cache.emit) return;
  const { mini, note } = miniSnapshot(nodes);
  // Subtree gone (a dialog owns the window): nothing to log, but the live view must
  // hear about it or it keeps showing a frame the panel may no longer be on.
  if (!mini) {
    if (cache.miniSig !== note) {
      cache.miniSig = note;
      cache.emit("mini-frame", { mini: null, miniNote: note });
    }
    return;
  }
  const detail = miniSummary(mini);
  const message = `Mini screen: ${mini.view}${detail ? ` — ${detail}` : ""}`;
  // Compare the line we would print, not the raw tree: a change the summary can't
  // show would otherwise log a second, identical-looking entry.
  if (message === cache.miniSig) return;
  cache.miniSig = message;
  cache.emit("log", { index: -1, screen: "mini", message });
  // The same read, in drawable form, for the run aside's live view of the panel.
  cache.emit("mini-frame", { mini, miniNote: null });
}

async function resolveNode(driver, opts, cache) {
  let node = findNode(await getNodes(driver, cache), opts);
  // A miss on the cached tree usually means the screen changed — re-dump once.
  if (!node && cache && cache.nodes) node = findNode(await getNodes(driver, cache, true), opts);
  return node;
}

async function waitFor(driver, opts, timeout, cache) {
  timeout = clampTimeout(timeout);
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const nodes = await getNodes(driver, cache, true); // always poll a fresh tree
    if (nodeExists(nodes, opts)) return; // cache now holds the current tree
    const err = appErrorDialog(nodes, opts);
    if (err) throw new Error(`App error dialog: "${err}" — while waiting for ${opts.by}="${opts.value}"`);
    await sleep(600);
  }
  throw new Error(`Timed out waiting for ${opts.by}="${opts.value}"`);
}

// The app answers a backend hiccup with a modal ("Temporary problem / Sorry,
// please try again.") and nothing the flow is waiting for will ever appear behind
// it. Say that, instead of burning the whole timeout and reporting only that the
// element never showed up.
const APP_ERROR_RE = /please try again/i;
function appErrorDialog(nodes, opts) {
  // Not an error when the flow is deliberately waiting for that very dialog.
  if (APP_ERROR_RE.test(String(opts.value || ""))) return null;
  const hit = nodes.find((n) => n.screen !== "mini" && APP_ERROR_RE.test(n.text || ""));
  return hit ? hit.text.replace(/\s+/g, " ").trim() : null;
}

// Wait until the UI stops changing between polls (screen transition/animation
// settled), or the timeout elapses. Used to wait for a screen to "load" when we
// have no specific elements to match against. Never fails: on timeout we proceed
// with the latest tree (a screen with a clock/animation never fully settles).
async function waitForStable(driver, cache, timeout) {
  const deadline = Date.now() + clampTimeout(timeout ?? SCREEN_TIMEOUT_MS);
  let prevSig = null;
  do {
    const nodes = await driver.dumpTree();
    const sig = treeSignature(nodes);
    if (cache) cache.nodes = nodes; // keep the latest parsed tree available
    noteMiniScreen(nodes, cache);
    if (prevSig !== null && sig === prevSig) return; // settled — cache holds it
    prevSig = sig;
    await sleep(500);
  } while (Date.now() < deadline);
  // timed out — cache already holds the latest tree
}

// The moment a test fails: photograph the screen into the test's own artifacts
// folder (ctx.artifactDir, when the caller provides one) as well as the run folder,
// and emit a structured "failure" event — step, expected vs actual, error, stack —
// that index.js turns into the per-test report and the mail. Never throws.
async function reportFailure(driver, ctx, cache, f) {
  let shot = null;
  try {
    shot = await capture(driver, f.index, "failure", ctx, cache);
    ctx.emit("screenshot", { index: f.index, name: "failure", ...shot });
  } catch (e) {
    ctx.emit("log", { index: f.index, message: `Failure screenshot could not be taken: ${e.message}` });
  }
  let screenshot = null;
  if (shot && ctx.artifactDir) {
    try {
      await fs.mkdir(path.join(ctx.runDir, ctx.artifactDir), { recursive: true });
      screenshot = `${ctx.artifactDir}/failure.png`;
      await fs.copyFile(path.join(ctx.runDir, shot.url.split("/").pop()), path.join(ctx.runDir, screenshot));
    } catch { screenshot = null; }
  }
  if (!screenshot && shot) screenshot = shot.url.split("/").pop();
  ctx.emit("failure", { stepNumber: f.stepNumber, step: f.step, error: f.error, stack: f.stack, screenshot, screenshotUrl: shot?.url || null });
}

// A capture is both screens: the main LCD as PNG bytes, and the mini panel as the
// view tree it has to be read from. Returns {url, mini, miniNote} — the caller
// emits all three so the report shows the pair, live and after the fact.
async function capture(driver, index, name, ctx, cache) {
  const png = await driver.screenshot();
  const safe = String(name).replace(/[^\w.-]/g, "_");
  const file = `${String(index + 1).padStart(2, "0")}-${safe}.png`;
  await fs.writeFile(path.join(ctx.runDir, file), png);
  return { url: `${ctx.urlBase}/${file}`, ...(await captureMini(driver, cache)) };
}

// Name the mini view a capture caught, when it has a name: the view is worked out
// from resource-ids, and the Android 12 unit's mini subtree carries none, so
// "unknown" is the common answer there and says nothing worth logging.
const miniLabel = (mini) => (mini && mini.view && mini.view !== "unknown" ? ` (mini: ${mini.view})` : "");

// Read the mini panel to go with a screenshot. Dumped *after* the screencap, never
// alongside it: two concurrent adb reads is exactly what these terminals fail on.
// Never throws — a screenshot we can show one half of beats no screenshot at all.
async function captureMini(driver, cache) {
  if (driver.target !== "ntr") return { mini: null, miniNote: null }; // web has no second panel
  try {
    // A screenshot is the one place worth paying for the all-windows dump: the pair
    // is kept, and a blank half would be wrong rather than merely stale.
    const { mini, note } = await readMini(await getNodes(driver, cache, true), driver.serial);
    return { mini, miniNote: note };
  } catch (e) {
    return { mini: null, miniNote: `the mini panel could not be read (${e.message})` };
  }
}

// Provisioning the terminal to a branch from inside a flow.
//
// Two halves, two step types:
//
//   checkDeviceBranch  Which device record is this terminal, and which branch is that
//                      record on? The terminal names its own device id every time the
//                      app starts: it publishes its AWS IoT shadow as
//                        I/Terminal: [MQTT Call: nm_preprod_76684] publishing: {...}
//                      The id is looked up in the support tool, which gives the merchant,
//                      branch, lane and serial. The result is saved as flow variables
//                      ({{deviceBranchId}} etc.) and can be asserted on (expectBranchId).
//
//   provisionDevice    Generates a provisioning code for this terminal's serial on a
//                      target branch, through the branch page's own "Provision device"
//                      call. The code lands in {{provisionCode}}; the flow then types it
//                      into com.appcard.appdownload on the terminal, like an installer would.
//
// The support tool itself is never called from here directly: the calls go through
// Support Tool NG (~/Desktop/Sandra), which already holds the ST session, the CSRF token
// and a history of every write. It must be running and signed in to preprod.
//
// Preprod only, on purpose: provisioning disconnects the serial from its current device
// record. ENV is a constant, not a setting, and the terminal's own reported environment
// is checked against it before anything is written.

export const ENV = "preprod";
export const DEFAULT_SUPPORT_TOOL_URL = "http://127.0.0.1:4777";
export const APPDOWNLOAD_APP_ID = "com.appcard.appdownload";

// "[MQTT Call: nm_preprod_76684]" -> thing "nm_preprod_76684", env "nm_preprod", id 76684.
const ANNOUNCE_RE = /\[MQTT Call: (\S+?)_(\d+)\]/;

/** Every device-id announcement in a block of logcat text, oldest first. */
export function parseAnnouncements(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = ANNOUNCE_RE.exec(line);
    if (m) out.push({ line, envName: m[1], deviceId: m[2], thing: `${m[1]}_${m[2]}` });
  }
  return out;
}

/** "nm_preprod" -> "preprod"; anything else naming prod -> "prod"; otherwise as reported. */
export function envOfThing(envName) {
  const e = String(envName || "");
  if (/preprod/i.test(e)) return "preprod";
  if (/prod/i.test(e)) return "prod";
  return e;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits here can legitimately be long (the download + install after a code is entered
// takes minutes), so they are capped by the run watchdog, not the per-step cap.
function capTimeout(ms) {
  const runMax = parseInt(process.env.NTR_RUN_MAX_MS || "1800000", 10) || 1800000;
  return Math.max(5000, Math.min(Number(ms) || 0, runMax));
}

/**
 * The device id the terminal app announces.
 *   mode "current"   the latest announcement already in the log; relaunches the app
 *                    when there is none (the log is cleared at the start of each run)
 *   mode "relaunch"  restart the app and take the announcement it makes on start
 *   mode "wait"      don't touch the app; wait for a *new* announcement (e.g. the
 *                    first start after appdownload installed and launched it)
 */
export async function readAnnouncedDevice(driver, { mode = "current", appId, timeout = 60000, log = () => {}, isCancelled } = {}) {
  if (typeof driver.readAppLog !== "function") throw new Error("Reading the terminal's device id needs the terminal (not the browser)");
  const seen = new Set();
  const before = parseAnnouncements(await driver.readAppLog());
  for (const a of before) seen.add(a.line);
  if (mode === "current" && before.length) return before[before.length - 1];
  if (mode !== "wait") {
    if (!appId) throw new Error("checkDeviceBranch requires an appId");
    log(mode === "current" ? `No device id in the log yet — restarting ${appId} so it announces itself` : `Restarting ${appId} so it announces its device id`);
    await driver.forceStop(appId);
    await sleep(500);
    await driver.launch(appId);
  } else {
    log(`Waiting for the terminal app to start and announce its device id (up to ${Math.round(timeout / 1000)} s)`);
  }
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (isCancelled && isCancelled()) throw new Error("Stopped");
    await sleep(2500);
    let text = "";
    try { text = await driver.readAppLog(); } catch { continue; } // terminal busy installing — try again
    const fresh = parseAnnouncements(text).filter((a) => !seen.has(a.line));
    if (fresh.length) return fresh[fresh.length - 1];
  }
  throw new Error(`The terminal app did not announce its device id within ${Math.round(timeout / 1000)} s`);
}

/** Thin client for Support Tool NG's API (the same calls its own UI makes). */
export function supportToolClient({ base = process.env.NTR_SUPPORT_TOOL_URL || DEFAULT_SUPPORT_TOOL_URL, env = ENV, fetchImpl = globalThis.fetch } = {}) {
  base = String(base).replace(/\/+$/, "");
  async function call(method, p, body) {
    let res;
    try {
      res = await fetchImpl(base + p, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw new Error(`Support Tool NG isn't answering at ${base} (${e.cause?.code || e.message}) — start it (~/Desktop/Sandra, npm start) and sign in to ${env}`);
    }
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    if (res.status === 401) throw new Error(`Support Tool NG has no ${env} session — open it, sign in to ${env.toUpperCase()}, then run again`);
    return { status: res.status, json: json || {} };
  }
  const fail = (what, r) => { throw new Error(`${what} failed: ${r.json.error || r.json.message || "HTTP " + r.status}`); };
  return {
    base,
    env,
    async lookupDevice(deviceId) {
      const r = await call("GET", `/api/devices/lookup?env=${env}&deviceId=${encodeURIComponent(deviceId)}`);
      if (r.status >= 400) fail(`Looking up device ${deviceId}`, r);
      return r.json.device || null;
    },
    async lookupBranch(branchId) {
      const r = await call("GET", `/api/branches/lookup?env=${env}&branchId=${encodeURIComponent(branchId)}`);
      if (r.status >= 400) fail(`Looking up branch ${branchId}`, r);
      return r.json.branch || null;
    },
    // { ok, code, conflictDeviceId, error, message } — see Sandra server/index.js "provision-device".
    async provision(merchantId, branchId, payload) {
      const r = await call("POST", `/api/merchant/${merchantId}/branches/${branchId}/provision-device`, { env, source: "ntr-automation", ...payload });
      if (r.status >= 400 && r.json.conflictDeviceId == null && !r.json.code) fail(`Provisioning on branch ${branchId}`, r);
      return r.json;
    },
  };
}

const isNum = (v) => /^\d+$/.test(String(v ?? "").trim());

function describeDevice(d, branch) {
  const bname = branch && branch.name ? ` "${branch.name}"` : "";
  const lane = d.lane ? `, lane ${d.lane}` : "";
  return `device ${d.id}${d.name ? ` (${d.name})` : ""} — branch ${d.branchId}${bname} of merchant ${d.merchantId}${lane}${d.status ? `, ${d.status}` : ""}`;
}

/** The checkDeviceBranch step. Returns the registration it saved into ctx.vars. */
export async function checkDeviceBranch(step, driver, ctx, log, client = supportToolClient()) {
  const mode = step.mode || "current";
  const timeout = capTimeout(step.timeout ?? (mode === "wait" ? 900000 : 60000));
  const ann = await readAnnouncedDevice(driver, { mode, appId: step.appId || ctx.appId, timeout, log, isCancelled: ctx.isCancelled });
  const env = envOfThing(ann.envName);
  if (env !== client.env) throw new Error(`The terminal is on ${ann.envName} (thing ${ann.thing}), not ${client.env} — provisioning tests only run on ${client.env}`);
  const device = await client.lookupDevice(ann.deviceId);
  if (!device) throw new Error(`The terminal says it is device ${ann.deviceId}, but the support tool has no such device on ${client.env}`);
  let branch = null;
  try { branch = await client.lookupBranch(device.branchId); } catch { /* name is a nicety */ }
  const p = step.saveAs || "device";
  const vars = {
    [`${p}Id`]: String(device.id),
    [`${p}MerchantId`]: String(device.merchantId),
    [`${p}BranchId`]: String(device.branchId),
    [`${p}BranchName`]: branch ? branch.name || "" : "",
    [`${p}Lane`]: String(device.lane ?? ""),
    [`${p}LaneId`]: String(device.laneId ?? ""),
    [`${p}Serial`]: String(device.serial ?? ""),
    [`${p}Status`]: String(device.status ?? ""),
  };
  ctx.vars = ctx.vars || {};
  Object.assign(ctx.vars, vars);
  log(`Terminal is ${describeDevice(device, branch)} (saved as {{${p}BranchId}}, {{${p}Serial}}, …)`);
  if (step.expectBranchId != null && String(step.expectBranchId).trim() !== "") {
    const want = String(step.expectBranchId).trim();
    if (want !== String(device.branchId)) throw new Error(`Expected the terminal on branch ${want}, but it is on branch ${device.branchId}${branch && branch.name ? ` ("${branch.name}")` : ""}`);
    log(`Check ok: the terminal is on branch ${want}`);
  }
  if (step.expectNotBranchId != null && String(step.expectNotBranchId).trim() !== "") {
    const not = String(step.expectNotBranchId).trim();
    if (not === String(device.branchId)) throw new Error(`Expected the terminal NOT to be on branch ${not}, but it is`);
    log(`Check ok: the terminal is not on branch ${not}`);
  }
  return { device, branch, announcement: ann };
}

/** The provisionDevice step. Saves the code into ctx.vars[saveAs || "provisionCode"]. */
export async function provisionDevice(step, driver, ctx, log, client = supportToolClient()) {
  const branchId = String(step.branchId ?? "").trim();
  if (!isNum(branchId)) throw new Error(`provisionDevice needs a numeric target branch (got "${step.branchId ?? ""}")`);
  const jbrain = !!step.jbrain;
  const laneType = step.laneType === "appcard_lane_id" ? "appcard_lane_id" : "lane_number";
  const laneId = String(step.laneId ?? "").trim();
  if (!jbrain && !isNum(laneId)) throw new Error(`provisionDevice needs a lane (got "${step.laneId ?? ""}") — or tick JBrain device`);
  const saveAs = step.saveAs || "provisionCode";
  ctx.vars = ctx.vars || {};

  // 1. Where is the terminal now? Use the earlier checkDeviceBranch step when there
  //    was one, otherwise check here — this is the "before" every provisioning reports.
  if (!ctx.vars.deviceBranchId) {
    log("Checking which branch the terminal is on before provisioning");
    await checkDeviceBranch({ appId: step.appId }, driver, ctx, log, client);
  } else {
    log(`Before: the terminal is device ${ctx.vars.deviceId} on branch ${ctx.vars.deviceBranchId}${ctx.vars.deviceBranchName ? ` ("${ctx.vars.deviceBranchName}")` : ""}`);
  }
  ctx.vars.provisionFromBranchId = ctx.vars.deviceBranchId;
  ctx.vars.provisionBranchId = branchId;
  ctx.vars.provisionSkipped = "";

  if (String(ctx.vars.deviceBranchId) === branchId) {
    const policy = step.ifOnBranch || "provision";
    if (policy === "fail") throw new Error(`The terminal is already on branch ${branchId}`);
    if (policy === "skip") {
      ctx.vars[saveAs] = "";
      ctx.vars.provisionSkipped = "1";
      log(`The terminal is already on branch ${branchId} — skipping provisioning (screens with "runIf": "${saveAs}" will be skipped)`);
      return null;
    }
    log(`The terminal is already on branch ${branchId} — provisioning it again anyway`);
  }

  // 2. The target branch's merchant (the call is merchant-scoped).
  let merchantId = String(step.merchantId ?? "").trim();
  const target = await client.lookupBranch(branchId);
  if (!target) throw new Error(`Branch ${branchId} doesn't exist on ${client.env}`);
  if (merchantId && merchantId !== String(target.merchantId)) throw new Error(`Branch ${branchId} belongs to merchant ${target.merchantId}, not ${merchantId}`);
  merchantId = String(target.merchantId);

  const serial = String(step.serial || ctx.vars.deviceSerial || "").trim().toUpperCase();
  if (!serial) throw new Error("No serial to provision: the terminal's device record has none — set the step's serial");

  const payload = { laneType, laneId: jbrain ? "" : laneId, serial, extra: !!step.extra, jbrain };
  const where = `branch ${branchId}${target.name ? ` "${target.name}"` : ""} of merchant ${merchantId}${jbrain ? " (JBrain, no lane)" : `, ${laneType.replace("_", " ")} ${laneId}`}`;
  log(`Provisioning serial ${serial} to ${where}`);

  // 3. Generate the code; a serial still attached to a device record answers with that
  //    record instead. Forcing detaches it — only ever allowed for the terminal's own record.
  let out = await client.provision(merchantId, branchId, { ...payload, force: false });
  if (!out.code && out.conflictDeviceId != null) {
    const conflict = String(out.conflictDeviceId);
    const own = conflict === String(ctx.vars.deviceId);
    if ((step.onConflict || "fail") !== "force") throw new Error(`Serial ${serial} is already in use by device ${conflict}${own ? " (this terminal's current record)" : ""} — set "If the serial is in use" to force to detach it`);
    if (!own) throw new Error(`Serial ${serial} is in use by device ${conflict}, which is not this terminal's record (device ${ctx.vars.deviceId}) — refusing to force`);
    log(`Serial ${serial} is attached to device ${conflict} (this terminal's current record) — detaching it and provisioning`);
    out = await client.provision(merchantId, branchId, { ...payload, force: true });
  }
  if (!out.code) throw new Error(`Provisioning on branch ${branchId} failed: ${out.error || out.message || "no code returned"}`);
  ctx.vars[saveAs] = String(out.code);
  log(`Provisioning code ${out.code} generated (saved as {{${saveAs}}}) — enter it on the terminal in ${APPDOWNLOAD_APP_ID}`);
  return { code: String(out.code), merchantId, branchId, serial };
}

// The variables checkDeviceBranch saves, after its prefix (`saveAs`, default "device").
const DEVICE_VAR_SUFFIXES = ["Id", "MerchantId", "BranchId", "BranchName", "Lane", "LaneId", "Serial", "Status"];

/**
 * Names of the run variables a step sets while it runs, so a check of a flow's
 * {{variables}} can count them as declared. Keep in step with checkDeviceBranch and
 * provisionDevice above.
 */
export function varsSetBy(step) {
  if (!step || typeof step !== "object") return [];
  const device = (p) => DEVICE_VAR_SUFFIXES.map((s) => `${p}${s}`);
  if (step.type === "checkDeviceBranch") return device(step.saveAs || "device");
  if (step.type === "provisionDevice") {
    // It runs checkDeviceBranch itself (default prefix) when no earlier step did.
    return [...device("device"), step.saveAs || "provisionCode", "provisionFromBranchId", "provisionBranchId", "provisionSkipped"];
  }
  return [];
}

/** Is a run variable "set"? For a screen's runIf ("name", or "!name" for the opposite). */
export function varIsSet(vars, expr) {
  const neg = String(expr || "").trim().startsWith("!");
  const name = String(expr || "").trim().replace(/^!/, "").replace(/^\{\{\s*|\s*\}\}$/g, "");
  const v = vars ? vars[name] : undefined;
  const set = v != null && !["", "0", "false"].includes(String(v).trim().toLowerCase());
  return neg ? !set : set;
}

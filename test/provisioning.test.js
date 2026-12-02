import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { parseAnnouncements, envOfThing, checkDeviceBranch, provisionDevice, supportToolClient, varIsSet } from "../server/provisioning.js";
import { runFlow } from "../server/engine.js";
import { validateFlow } from "../server/flow-validate.js";

const LINE = (id, env = "nm_preprod") =>
  `12-02 09:09:31.910 29046 29100 I Terminal: [MQTT Call: ${env}_${id}] publishing: {"state":{"reported":{"device_id":"${id}","env_name":"${env}"}}}`;

/** A terminal whose app log can gain lines — e.g. when it is relaunched. */
function fakeTerminal(lines = [], { onLaunch } = {}) {
  const t = {
    target: "fake",
    lines: [...lines],
    calls: [],
    async readAppLog() { return t.lines.join("\n"); },
    async forceStop(app) { t.calls.push(["stop", app]); },
    async launch(app) { t.calls.push(["launch", app]); if (onLaunch) onLaunch(t); },
    async dumpTree() { return []; },
    async screenshot() { return Buffer.alloc(0); },
  };
  return t;
}

/** A fake Support Tool NG: devices/branches by id, scripted provision answers. */
function fakeClient({ devices = {}, branches = {}, provision = [] } = {}) {
  const c = {
    env: "preprod",
    provisionCalls: [],
    async lookupDevice(id) { return devices[id] || null; },
    async lookupBranch(id) { return branches[id] || null; },
    async provision(mid, bid, payload) { c.provisionCalls.push({ mid, bid, ...payload }); return provision.shift() || { error: "no script" }; },
  };
  return c;
}

const DEV = { id: 76684, merchantId: 2490, branchId: 1111, name: "Lane 1", status: "active", lane: "1", laneId: "1431", serial: "861234567890123" };
const BR = { 1111: { id: 1111, merchantId: 2490, name: "Home" }, 2222: { id: 2222, merchantId: 2490, name: "Target" } };

describe("device-id announcements", () => {
  it("reads the thing, env and device id from the MQTT line", () => {
    const [a] = parseAnnouncements("noise\n" + LINE(76684) + "\nmore noise");
    assert.equal(a.deviceId, "76684");
    assert.equal(a.envName, "nm_preprod");
    assert.equal(a.thing, "nm_preprod_76684");
  });
  it("maps env names to preprod / prod", () => {
    assert.equal(envOfThing("nm_preprod"), "preprod");
    assert.equal(envOfThing("nm_prod"), "prod");
  });
});

describe("checkDeviceBranch", () => {
  it("saves the registration as variables and passes the expected branch", async () => {
    const ctx = { vars: {}, appId: "app" };
    await checkDeviceBranch({ expectBranchId: "1111" }, fakeTerminal([LINE(76684)]), ctx, () => {}, fakeClient({ devices: { 76684: DEV }, branches: BR }));
    assert.equal(ctx.vars.deviceId, "76684");
    assert.equal(ctx.vars.deviceBranchId, "1111");
    assert.equal(ctx.vars.deviceBranchName, "Home");
    assert.equal(ctx.vars.deviceSerial, "861234567890123");
  });
  it("fails when the terminal is on another branch", async () => {
    await assert.rejects(
      checkDeviceBranch({ expectBranchId: "2222" }, fakeTerminal([LINE(76684)]), { vars: {} }, () => {}, fakeClient({ devices: { 76684: DEV }, branches: BR })),
      /Expected the terminal on branch 2222, but it is on branch 1111/
    );
  });
  it("relaunches the app when the log has no announcement yet", async () => {
    const t = fakeTerminal([], { onLaunch: (x) => x.lines.push(LINE(76684)) });
    const ctx = { vars: {}, appId: "com.appcard.androidterminal" };
    await checkDeviceBranch({}, t, ctx, () => {}, fakeClient({ devices: { 76684: DEV }, branches: BR }));
    assert.deepEqual(t.calls.map((c) => c[0]), ["stop", "launch"]);
    assert.equal(ctx.vars.deviceBranchId, "1111");
  });
  it("refuses a terminal reporting a non-preprod environment", async () => {
    await assert.rejects(
      checkDeviceBranch({}, fakeTerminal([LINE(5, "nm_prod")]), { vars: {} }, () => {}, fakeClient({ devices: { 5: DEV } })),
      /not preprod/
    );
  });
});

describe("provisionDevice", () => {
  const base = () => ({ vars: {}, appId: "app" });
  it("checks the branch first, then forces only off the terminal's own record", async () => {
    const client = fakeClient({ devices: { 76684: DEV }, branches: BR, provision: [{ conflictDeviceId: 76684 }, { ok: true, code: "482913" }] });
    const ctx = base();
    const logs = [];
    await provisionDevice({ branchId: "2222", laneId: "3", onConflict: "force" }, fakeTerminal([LINE(76684)]), ctx, (m) => logs.push(m), client);
    assert.equal(ctx.vars.provisionFromBranchId, "1111");
    assert.equal(ctx.vars.provisionCode, "482913");
    assert.deepEqual(client.provisionCalls.map((c) => c.force), [false, true]);
    assert.equal(client.provisionCalls[0].serial, "861234567890123");
    assert.equal(client.provisionCalls[0].mid, "2490");
    assert.ok(logs.some((m) => /branch 1111/.test(m)), "logs where the terminal was before");
  });
  it("won't force a serial held by some other device", async () => {
    const client = fakeClient({ devices: { 76684: DEV }, branches: BR, provision: [{ conflictDeviceId: 99999 }] });
    await assert.rejects(
      provisionDevice({ branchId: "2222", laneId: "3", onConflict: "force" }, fakeTerminal([LINE(76684)]), base(), () => {}, client),
      /not this terminal's record/
    );
    assert.equal(client.provisionCalls.length, 1);
  });
  it("stops on a conflict unless told to force", async () => {
    const client = fakeClient({ devices: { 76684: DEV }, branches: BR, provision: [{ conflictDeviceId: 76684 }] });
    await assert.rejects(provisionDevice({ branchId: "2222", laneId: "3" }, fakeTerminal([LINE(76684)]), base(), () => {}, client), /already in use/);
  });
  it("skips when the terminal is already on the branch and ifOnBranch is skip", async () => {
    const client = fakeClient({ devices: { 76684: DEV }, branches: BR });
    const ctx = base();
    await provisionDevice({ branchId: "1111", laneId: "1", ifOnBranch: "skip" }, fakeTerminal([LINE(76684)]), ctx, () => {}, client);
    assert.equal(ctx.vars.provisionCode, "");
    assert.equal(ctx.vars.provisionSkipped, "1");
    assert.equal(client.provisionCalls.length, 0);
  });
  it("rejects a merchant that doesn't own the branch", async () => {
    const client = fakeClient({ devices: { 76684: DEV }, branches: BR });
    await assert.rejects(provisionDevice({ branchId: "2222", laneId: "3", merchantId: "1" }, fakeTerminal([LINE(76684)]), base(), () => {}, client), /belongs to merchant 2490/);
  });
  it("needs a branch and a lane", async () => {
    await assert.rejects(provisionDevice({ branchId: "", laneId: "3" }, fakeTerminal(), base(), () => {}, fakeClient()), /numeric target branch/);
    await assert.rejects(provisionDevice({ branchId: "2222" }, fakeTerminal(), base(), () => {}, fakeClient()), /needs a lane/);
  });
});

describe("supportToolClient", () => {
  it("talks to Support Tool NG's API and explains a missing session", async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.method + " " + req.url);
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/api/devices/lookup")) return res.end(JSON.stringify({ device: DEV }));
      res.statusCode = 401;
      res.end(JSON.stringify({ code: "LOGIN_REQUIRED" }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const c = supportToolClient({ base: `http://127.0.0.1:${server.address().port}` });
      assert.equal((await c.lookupDevice(76684)).branchId, 1111);
      await assert.rejects(c.provision(2490, 2222, { serial: "1" }), /no preprod session/);
      assert.deepEqual(seen, ["GET /api/devices/lookup?env=preprod&deviceId=76684", "POST /api/merchant/2490/branches/2222/provision-device"]);
    } finally {
      server.close();
    }
  });
  it("says so when Support Tool NG isn't running", async () => {
    const c = supportToolClient({ base: "http://127.0.0.1:9" });
    await assert.rejects(c.lookupBranch(1), /isn't answering/);
  });
});

describe("screen runIf", () => {
  it("varIsSet treats blank, 0 and false as unset, and supports !name", () => {
    assert.equal(varIsSet({ a: "123" }, "a"), true);
    assert.equal(varIsSet({ a: "" }, "a"), false);
    assert.equal(varIsSet({}, "a"), false);
    assert.equal(varIsSet({ a: "" }, "!a"), true);
    assert.equal(varIsSet({ a: "1" }, "{{a}}"), true);
  });
  it("skips a screen's steps when its variable is unset, runs them when set", async () => {
    const taps = [];
    const d = { target: "fake", async dumpTree() { return []; }, async screenshot() { return Buffer.alloc(0); }, async tap(x, y) { taps.push([x, y]); } };
    const flow = (code) => ({
      name: "t", resetSession: false,
      screens: [
        { name: "Code", runIf: "provisionCode", wait: { type: "none" }, steps: [{ type: "tap", x: 1, y: 1 }] },
        { name: "Always", wait: { type: "none" }, steps: [{ type: "tap", x: 2, y: 2 }] },
      ],
      _code: code,
    });
    let r = await runFlow(flow(""), d, { emit() {}, vars: { provisionCode: "" } });
    assert.equal(r.status, "passed");
    assert.deepEqual(taps, [[2, 2]]);
    taps.length = 0;
    r = await runFlow(flow("1"), d, { emit() {}, vars: { provisionCode: "482913" } });
    assert.deepEqual(taps, [[1, 1], [2, 2]]);
  });
});

describe("validation", () => {
  it("accepts the new steps and requires a branch and lane", () => {
    const ok = validateFlow({ name: "p", steps: [{ type: "checkDeviceBranch" }, { type: "provisionDevice", branchId: "1", laneId: "2" }] });
    assert.equal(ok.ok, true, ok.errors.join("; "));
    const bad = validateFlow({ name: "p", steps: [{ type: "provisionDevice" }, { type: "checkDeviceBranch", mode: "soon" }] });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors.length, 3);
  });
  it("the shipped provisioning flow validates", async () => {
    const { readFile } = await import("node:fs/promises");
    const f = JSON.parse(await readFile(new URL("../flows/provision-terminal-to-branch.json", import.meta.url), "utf8"));
    const v = validateFlow(f);
    assert.equal(v.ok, true, v.errors.join("; "));
  });
});

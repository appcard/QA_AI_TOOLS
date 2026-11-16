// Remembered wireless (adb over TCP/IP) terminals, plus the reconnect loop that
// keeps them attached.
//
// A wireless link is not durable the way a cable is: the device drops off when it
// reboots, when the Wi-Fi roams, or when the adb server restarts. So each endpoint
// the user pairs is written to disk, and a background timer re-runs `adb connect`
// for any remembered endpoint that isn't currently in `adb devices`. That is what
// makes "no cable" hold across a server restart or a terminal reboot instead of
// only until the first hiccup.
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as adb from "./adb.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, "..", "wireless-devices.json");

const serialOf = (host, port) => `${host}:${port}`;

async function readAll() {
  try {
    const arr = JSON.parse(await fs.readFile(FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}
async function writeAll(list) {
  await fs.writeFile(FILE, JSON.stringify(list, null, 2));
}

/** Remembered endpoints, newest first. */
export async function list() {
  const list = await readAll();
  list.sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
  return list;
}

/** Add or refresh an endpoint. Keyed by serial, so re-pairing updates in place. */
export async function remember(host, port, extra = {}) {
  const list = await readAll();
  const serial = serialOf(host, port);
  const now = new Date().toISOString();
  const existing = list.find((d) => d.serial === serial);
  if (existing) {
    Object.assign(existing, extra, { host, port, serial, lastSeenAt: now });
  } else {
    list.push({ serial, host, port, model: null, ...extra, addedAt: now, lastSeenAt: now });
  }
  await writeAll(list);
  return list.find((d) => d.serial === serial);
}

export async function forget(serial) {
  const list = await readAll();
  const next = list.filter((d) => d.serial !== serial);
  await writeAll(next);
  return list.length !== next.length;
}

/** Mark an endpoint as seen online (so the UI can show how stale a link is). */
async function touch(serial, model) {
  const list = await readAll();
  const d = list.find((x) => x.serial === serial);
  if (!d) return;
  d.lastSeenAt = new Date().toISOString();
  if (model) d.model = model;
  await writeAll(list);
}

/** One real round-trip to the device, to tell a live link from a half-open one. */
async function ping(serial) {
  try {
    // adbText's own retry disconnects, reconnects and re-runs when the link is
    // half-open, so a ping that has to work for it is also the repair.
    const r = await adb.adbText(["-s", serial, "shell", "echo", "ok"], { timeout: 8000 });
    return r.stdout.includes("ok");
  } catch {
    return false;
  }
}

/**
 * Try to attach every remembered endpoint that isn't already usable. Returns the
 * serials it (re)connected. Never throws — an unreachable terminal is the normal
 * case when it's powered off, not an error worth surfacing on a timer.
 */
export async function reconnectAll({ ping: doPing = false } = {}) {
  const known = await readAll();
  if (!known.length && !doPing) return [];
  let attached = [];
  try {
    attached = await adb.listDevices();
  } catch {
    return [];
  }
  // Keep-alive also covers links made by hand (`adb connect`) that were never
  // paired through the UI: they go half-open exactly the same way, and the serial
  // itself carries the host:port needed to bring one back. `touch` ignores a
  // serial it doesn't know, so nothing gets written for these.
  const targets = [...known];
  if (doPing) {
    for (const a of attached) {
      if (a.state !== "device" || !adb.isWirelessSerial(a.serial)) continue;
      if (targets.some((t) => t.serial === a.serial)) continue;
      const i = a.serial.lastIndexOf(":");
      targets.push({ serial: a.serial, host: a.serial.slice(0, i), port: Number(a.serial.slice(i + 1)) });
    }
  }
  const reconnected = [];
  for (const d of targets) {
    const live = attached.find((a) => a.serial === d.serial);
    if (live && live.state === "device") {
      // `adb devices` answers from the local adb server's transport table, which
      // goes on reporting "device" for a wireless link whose TCP side is already
      // half-open - the terminal rebooted, or the AP dropped it. Only a real
      // round-trip to the device proves the link still carries traffic.
      if (!doPing || (await ping(d.serial))) {
        await touch(d.serial, live.model);
        continue;
      }
      /* ping failed even after adbText bounced it - fall through to a full reconnect */
    }
    // A stale entry stuck in "offline"/"unauthorized" never recovers on its own;
    // drop it first so the fresh connect starts from a clean slate.
    if (live) await adb.disconnect(d.serial).catch(() => {});
    try {
      // Bounded because this runs on a timer and a powered-off terminal must not
      // hold the loop for the full handshake wait — but long enough for a real
      // first connect, which takes several seconds after the terminal boots.
      await adb.connect(d.host, d.port, { timeout: 10000 });
      reconnected.push(d.serial);
      await touch(d.serial);
    } catch {
      /* terminal is off or on another network — try again next tick */
    }
  }
  return reconnected;
}

let timer = null;

/** Start the reconnect loop (idempotent). Runs once immediately, then on an interval. */
export function startAutoReconnect({ intervalMs = 20000, pingDevices = false, onReconnect } = {}) {
  if (timer) return;
  let busy = false;
  const tick = async () => {
    if (busy) return; // connects can take seconds; never stack them up
    busy = true;
    try {
      const serials = await reconnectAll({ ping: pingDevices });
      if (serials.length && onReconnect) onReconnect(serials);
    } catch {
      /* ignore */
    } finally {
      busy = false;
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
}

/**
 * Make the terminal send one packet to this PC before we try to reach it.
 *
 * A terminal that has been idle on Wi-Fi is not addressable from here until it
 * talks: the AP has aged it out and neither side has the other's MAC, so the
 * first `adb connect` dies on ARP rather than on anything to do with adb. One
 * outbound ping from the terminal fixes both caches. Best-effort — pairing must
 * still be attempted when there is no ping binary or no shared subnet.
 */
async function primeArp(serial, candidates) {
  const sameSubnet = (a, b) => a.split(".").slice(0, 3).join(".") === b.split(".").slice(0, 3).join(".");
  const locals = Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => a.address);
  const pcIp = locals.find((l) => candidates.some((c) => sameSubnet(c.ip, l)));
  if (!pcIp) return;
  try {
    await adb.adbText(["-s", serial, "shell", "ping", "-c", "2", "-W", "1", pcIp], { timeout: 8000 });
  } catch { /* the connect attempts below are the real test */ }
}

/**
 * Full pairing for a device that is currently reachable (normally over USB):
 * restart its adbd on a TCP port, find its LAN address, connect, and remember it.
 * Returns the new wireless serial so the caller can switch the UI over to it.
 */
export async function pair(serial, port = adb.DEFAULT_TCPIP_PORT) {
  const candidates = await adb.deviceIps(serial);
  if (!candidates.length) {
    throw new Error(
      "Could not read the terminal's IP address — check that it is on Wi-Fi or Ethernet and connected to the same network as this PC."
    );
  }
  await adb.tcpip(serial, port);
  // adbd restarts on the new port; connecting immediately usually races it.
  await new Promise((r) => setTimeout(r, 1500));
  await primeArp(serial, candidates);

  // A terminal often holds several addresses (Wi-Fi plus a VPN tunnel, say) and
  // only some are routable from this PC, so try each rather than betting on one.
  // Retried against a deadline instead of a fixed attempt count: a terminal whose
  // Wi-Fi was idling takes several seconds to answer on the LAN again after adbd
  // restarts, and a two-shot loop calls that a failure while it is still waking.
  let ip = null;
  const deadline = Date.now() + 45000;
  do {
    for (const c of candidates) {
      try {
        await adb.connect(c.ip, port, { timeout: 8000 });
        ip = c.ip;
        break;
      } catch { /* try the next address */ }
    }
    if (!ip) await new Promise((r) => setTimeout(r, 1500));
  } while (!ip && Date.now() < deadline);
  // A connect that timed out may still be in flight inside the adb server — give
  // the transports a moment to appear before calling the pairing a failure.
  if (!ip) {
    for (const c of candidates) {
      if (await adb.waitForDevice(serialOf(c.ip, port), { timeout: 5000 })) {
        ip = c.ip;
        break;
      }
    }
  }
  if (!ip) {
    const tried = candidates.map((c) => `${c.ip} (${c.iface})`).join(", ");
    throw new Error(
      `The terminal switched to TCP mode but none of its addresses answered on port ${port}: ${tried}. ` +
        "It is on a network this PC cannot reach — put both on the same Wi-Fi, or ask for client isolation to be turned off on that access point."
    );
  }

  const wirelessSerial = serialOf(ip, port);
  let model = null;
  try {
    model = (await adb.listDevices()).find((d) => d.serial === wirelessSerial)?.model || null;
  } catch { /* label is cosmetic */ }
  const persisted = await adb.persistTcpipPort(wirelessSerial, port);
  await remember(ip, port, { model });
  return { serial: wirelessSerial, ip, port, model, persisted };
}

// ---------- LAN scan ----------
// Pairing over USB is not always possible (the terminal is already deployed, or
// its cable is gone), but a unit left in TCP mode is simply a host with adbd
// listening. So sweep this PC's own /24 for that open port and offer what answers.

/** The /24 this PC sits on, per non-internal IPv4 interface. */
function localSubnets() {
  const seen = new Map(); // base -> { iface, ip, base }
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== "IPv4" || a.internal) continue;
      // Clamped to /24 whatever the real mask says: 254 probes is a click, 65k is not.
      const base = a.address.split(".").slice(0, 3).join(".");
      if (!seen.has(base)) seen.set(base, { iface, ip: a.address, base });
    }
  }
  return [...seen.values()];
}

/** True if a TCP connect to host:port completes inside `timeout` ms. */
function probe(host, port, timeout) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeout);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
    s.connect(port, host);
  });
}

async function pooled(items, limit, fn) {
  const out = [];
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const r = await fn(items[i++]);
      if (r) out.push(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Find terminals on the LAN that are already listening for adb. Returns
 * [{ ip, port, serial, model, known, connected }], lowest address first.
 *
 * An open port is a candidate, not a proof — anything could be on 5555 — so the
 * caller still goes through the normal connect path to actually attach it.
 */
export async function scan({ port = adb.DEFAULT_TCPIP_PORT, timeout = 600, concurrency = 128 } = {}) {
  const subnets = localSubnets();
  const mine = new Set(subnets.map((s) => s.ip));
  const hosts = [];
  for (const s of subnets) {
    for (let n = 1; n <= 254; n++) {
      const ip = `${s.base}.${n}`;
      if (!mine.has(ip)) hosts.push(ip);
    }
  }
  const found = await pooled(hosts, concurrency, async (ip) => ((await probe(ip, port, timeout)) ? ip : null));

  const known = await readAll();
  let attached = [];
  try { attached = await adb.listDevices(); } catch { /* label only */ }
  const octets = (ip) => ip.split(".").map(Number);
  found.sort((a, b) => {
    const [x, y] = [octets(a), octets(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3];
  });
  return found.map((ip) => {
    const serial = serialOf(ip, port);
    const live = attached.find((d) => d.serial === serial);
    const k = known.find((d) => d.serial === serial);
    return {
      ip,
      port,
      serial,
      model: live?.model || k?.model || null,
      known: !!k,
      connected: live?.state === "device",
    };
  });
}

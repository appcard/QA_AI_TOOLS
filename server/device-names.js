// User-given names for terminals ("Lane 3", "QA bench"), so the UI shows something
// meaningful instead of an adb serial.
//
// Keyed by the device's hardware serial (ro.serialno), not by the adb serial: the
// adb serial is the USB serial on a cable and "<ip>:<port>" over Wi-Fi, so a name
// keyed on it would vanish the moment the terminal goes wireless or DHCP hands out
// a different address. Every adb serial a unit has answered to is recorded too, so
// past runs — which only stored the serial they used — can still be labelled.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, "..", "device-names.json");

/** Stable key for a device record from adb.listDevices(). */
export const keyFor = (dev) => (dev && (dev.deviceId || dev.serial)) || null;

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

/** All named devices: [{ deviceId, name, model, serials: [...], updatedAt }]. */
export async function list() {
  const list = await readAll();
  list.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  return list;
}

/**
 * Name a device. `deviceId` is the hardware serial; `serial` is the adb serial it
 * is currently attached as (recorded so serial-only records can be resolved later).
 * An empty name clears it.
 */
export async function setName(deviceId, name, { serial = null, model = null } = {}) {
  if (!deviceId) throw new Error("deviceId is required");
  const clean = String(name ?? "").trim().slice(0, 60);
  const list = await readAll();
  const entry = list.find((d) => d.deviceId === deviceId);

  if (!clean) {
    // Clearing the name drops the record entirely — there is nothing else in it
    // worth keeping, and a blank entry would just shadow the model name.
    const next = list.filter((d) => d.deviceId !== deviceId);
    await writeAll(next);
    return null;
  }

  const now = new Date().toISOString();
  if (entry) {
    entry.name = clean;
    entry.updatedAt = now;
    if (model) entry.model = model;
    if (serial && !entry.serials.includes(serial)) entry.serials.push(serial);
    await writeAll(list);
    return entry;
  }
  const created = { deviceId, name: clean, model, serials: serial ? [serial] : [], updatedAt: now };
  list.push(created);
  await writeAll(list);
  return created;
}

/** Record that a device answered to this adb serial, so old runs can be labelled. */
export async function noteSerial(deviceId, serial) {
  if (!deviceId || !serial) return;
  const list = await readAll();
  const entry = list.find((d) => d.deviceId === deviceId);
  if (!entry || entry.serials.includes(serial)) return;
  entry.serials.push(serial);
  await writeAll(list);
}

/**
 * Attach names to a list of devices from adb.listDevices(). Also records each
 * device's current adb serial against its name.
 */
export async function decorate(devices) {
  const named = await readAll();
  if (!named.length) return devices.map((d) => ({ ...d, name: null }));
  const out = [];
  for (const d of devices) {
    const entry = named.find((n) => n.deviceId === keyFor(d)) || named.find((n) => n.serials.includes(d.serial));
    if (entry) await noteSerial(entry.deviceId, d.serial);
    out.push({ ...d, name: entry ? entry.name : null });
  }
  return out;
}

/** Name for an adb serial alone (for run history, which stored only the serial). */
export async function nameForSerial(serial) {
  if (!serial) return null;
  const named = await readAll();
  const entry = named.find((n) => n.deviceId === serial || n.serials.includes(serial));
  return entry ? entry.name : null;
}

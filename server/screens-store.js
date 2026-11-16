// File-backed store for reusable "screens" — named sets of element selectors
// that identify a screen, so flows can assert navigation ("now on screen X").
// Kept in one sidecar file next to flows.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeId, slug } from "./safe-id.js";
import { validateScreen } from "./flow-validate.js";
import { createMutex } from "./mutex.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FLOWS_DIR = path.join(__dirname, "..", "flows");
const SCREENS_FILE = path.join(FLOWS_DIR, "_screens.json");
// Section names are a small ordered registry so empty sections persist and can
// be renamed/deleted independently of the screens that reference them by name.
const SECTIONS_FILE = path.join(FLOWS_DIR, "_screen-sections.json");
// Screen reference screenshots live here and are served statically at /screen-shots.
export const IMAGES_DIR = path.join(__dirname, "..", "screen-shots");

// Every mutating op below is a read-modify-write against _screens.json and/or
// _screen-sections.json. Two near-simultaneous saves (two browser tabs) could
// otherwise both read the same "before" list and each write back a version
// missing the other's change — serialize them through one lock, same pattern
// as number-pools.js. Internal *Unlocked helpers call each other directly
// (never through the exported, locked wrappers) to avoid deadlocking on a
// lock this module already holds.
const withLock = createMutex();

// A match selector: { by: "text"|"id"|"desc", value, exact? }. All of a screen's
// selectors must be visible for the screen to be considered present.
function cleanMatch(match) {
  if (!Array.isArray(match)) return [];
  return match
    .filter((m) => m && m.value)
    .map((m) => ({
      by: ["text", "id", "desc"].includes(m.by) ? m.by : "text",
      value: String(m.value),
      ...(m.exact ? { exact: true } : {}),
    }));
}

async function readAll() {
  try {
    const arr = JSON.parse(await fs.readFile(SCREENS_FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeAll(list) {
  await fs.mkdir(FLOWS_DIR, { recursive: true });
  await fs.writeFile(SCREENS_FILE, JSON.stringify(list, null, 2));
}

export async function listScreens() {
  const list = await readAll();
  list.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  return list;
}

async function saveScreenUnlocked(input) {
  const list = await readAll();
  const now = new Date().toISOString();
  const name = String((input || {}).name || "").trim() || "New screen";
  const section = String((input || {}).section || "").trim();
  const match = cleanMatch((input || {}).match);
  // Which terminal build the reference pictures came from — free text, the
  // testers type what the About screen shows.
  const version = String((input || {}).version || "").trim();
  const { ok, errors } = validateScreen({ ...(input || {}), name, section, match });
  if (!ok) {
    const err = new Error("Invalid screen: " + errors.slice(0, 8).join("; "));
    err.status = 400;
    err.details = errors;
    throw err;
  }

  if (input.id) {
    input.id = assertSafeId(input.id, "screen id");
    const existing = list.find((s) => s.id === input.id);
    if (existing) {
      existing.name = name;
      existing.section = section;
      existing.match = match;
      existing.version = version;
      existing.updatedAt = now;
      await writeAll(list);
      if (section) await addSectionUnlocked(section); // keep the registry in sync on edits too
      return existing;
    }
  }
  // New screen — derive a unique id from the name.
  const ids = new Set(list.map((s) => s.id));
  let base = slug(name);
  let id = base;
  let n = 1;
  while (ids.has(id)) id = `${base}-${++n}`;
  const screen = { id, name, section, match, version, createdAt: now, updatedAt: now };
  list.push(screen);
  await writeAll(list);
  if (section) await addSectionUnlocked(section); // keep the section registry in sync
  return screen;
}
export async function saveScreen(input) { return withLock(() => saveScreenUnlocked(input)); }

// ---------- Sections ----------
async function readSections() {
  try {
    const arr = JSON.parse(await fs.readFile(SECTIONS_FILE, "utf8"));
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
async function writeSections(list) {
  await fs.mkdir(FLOWS_DIR, { recursive: true });
  await fs.writeFile(SECTIONS_FILE, JSON.stringify(list, null, 2));
}

// Registry order first, then any section names in use that aren't registered yet.
export async function listSections() {
  const reg = await readSections();
  const out = [...reg];
  for (const s of await readAll()) {
    const sec = (s.section || "").trim();
    if (sec && !out.includes(sec)) out.push(sec);
  }
  return out;
}

async function addSectionUnlocked(name) {
  const nm = String(name || "").trim();
  if (!nm) throw new Error("section name required");
  const reg = await readSections();
  if (!reg.includes(nm)) { reg.push(nm); await writeSections(reg); }
  return listSections();
}
export async function addSection(name) { return withLock(() => addSectionUnlocked(name)); }

async function renameSectionUnlocked(oldName, newName) {
  const nm = String(newName || "").trim();
  if (!nm) throw new Error("new section name required");
  const reg = await readSections();
  const i = reg.indexOf(oldName);
  if (i >= 0) reg[i] = nm;
  else if (!reg.includes(nm)) reg.push(nm);
  await writeSections([...new Set(reg)]);
  // Cascade the rename to every screen in that section.
  const list = await readAll();
  const now = new Date().toISOString();
  let changed = false;
  for (const s of list) if ((s.section || "") === oldName) { s.section = nm; s.updatedAt = now; changed = true; }
  if (changed) await writeAll(list);
  return listSections();
}
export async function renameSection(oldName, newName) { return withLock(() => renameSectionUnlocked(oldName, newName)); }

// Rewrite the registry in the given order (unknown names ignored, any missing
// registered names appended at the end so nothing is lost).
async function reorderSectionsUnlocked(order) {
  if (!Array.isArray(order)) throw new Error("order must be an array");
  const all = await listSections(); // full set (registry ∪ sections used by screens)
  const next = order.filter((x) => typeof x === "string" && all.includes(x));
  for (const s of all) if (!next.includes(s)) next.push(s);
  await writeSections(next);
  return listSections();
}
export async function reorderSections(order) { return withLock(() => reorderSectionsUnlocked(order)); }

async function deleteSectionUnlocked(name) {
  const reg = await readSections();
  await writeSections(reg.filter((s) => s !== name));
  // Screens in the deleted section become ungrouped.
  const list = await readAll();
  const now = new Date().toISOString();
  let changed = false;
  for (const s of list) if ((s.section || "") === name) { s.section = ""; s.updatedAt = now; changed = true; }
  if (changed) await writeAll(list);
  return listSections();
}
export async function deleteSection(name) { return withLock(() => deleteSectionUnlocked(name)); }

async function deleteScreenUnlocked(id) {
  id = assertSafeId(id, "screen id");
  const list = await readAll();
  const next = list.filter((s) => s.id !== id);
  if (next.length === list.length) return false;
  await writeAll(next);
  for (const f of [`${id}.png`, `${id}-en.png`, `${id}-es.png`]) {
    try { await fs.unlink(path.join(IMAGES_DIR, f)); } catch { /* not present */ }
  }
  return true;
}
export async function deleteScreen(id) { return withLock(() => deleteScreenUnlocked(id)); }

const LANGS = ["en", "es"];

// Store a per-language reference screenshot (PNG bytes) for a screen.
async function saveImageUnlocked(id, buffer, lang = "en", version = "") {
  id = assertSafeId(id, "screen id");
  const lg = LANGS.includes(lang) ? lang : "en";
  const list = await readAll();
  const screen = list.find((s) => s.id === id);
  if (!screen) throw new Error("screen not found");
  await fs.mkdir(IMAGES_DIR, { recursive: true });
  const file = `${id}-${lg}.png`;
  await fs.writeFile(path.join(IMAGES_DIR, file), buffer);
  screen.images = screen.images || {};
  screen.images[lg] = `/screen-shots/${file}`;
  // The picture is now from whatever build the device is running, so the version
  // follows it. A failed read (empty) leaves whatever was typed by hand.
  if (String(version || "").trim()) screen.version = String(version).trim();
  screen.updatedAt = new Date().toISOString();
  await writeAll(list);
  return screen;
}
export async function saveImage(id, buffer, lang = "en", version = "") { return withLock(() => saveImageUnlocked(id, buffer, lang, version)); }

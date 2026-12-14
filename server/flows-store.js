// Simple file-backed store for flows. Each flow is one JSON file under flows/.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeId, slug } from "./safe-id.js";
import { DEFAULT_APP_ID } from "./engine.js";
import { validateFlow } from "./flow-validate.js";
import { createMutex } from "./mutex.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FLOWS_DIR = path.join(__dirname, "..", "flows");
// Folders live in a single sidecar file so they don't get picked up as flows.
const FOLDERS_FILE = path.join(FLOWS_DIR, "_folders.json");

// createFolder/updateFolder/deleteFolder do a read-modify-write on the shared
// _folders.json (unlike per-flow files, which are one file per id). Two
// near-simultaneous folder edits could otherwise silently drop one — serialize
// them, same pattern as number-pools.js / screens-store.js.
const withFoldersLock = createMutex();

async function ensureDir() {
  await fs.mkdir(FLOWS_DIR, { recursive: true });
}

// Screens (named groups of steps) are the source of truth when present; the flat
// `steps` array is derived from them so older consumers (run history, the flow-list
// step count) keep working. Derived on every read as well as on save, so a flow
// file edited by hand can't serve a stale copy.
export function withFlatSteps(flow) {
  if (!flow || typeof flow !== "object") return flow;
  if (Array.isArray(flow.screens) && flow.screens.length) {
    flow.steps = flow.screens.flatMap((sc) =>
      (sc && Array.isArray(sc.steps) ? sc.steps : []).map((s) => ({ ...s, screen: sc.name }))
    );
  } else {
    flow.steps = Array.isArray(flow.steps) ? flow.steps : [];
  }
  return flow;
}

export async function listFlows() {
  await ensureDir();
  // Underscore-prefixed files are sidecars (_folders.json, _screens.json), not flows.
  const files = (await fs.readdir(FLOWS_DIR)).filter(
    (f) => f.endsWith(".json") && !f.startsWith("_")
  );
  const flows = [];
  for (const f of files) {
    try {
      const raw = await fs.readFile(path.join(FLOWS_DIR, f), "utf8");
      flows.push(withFlatSteps(JSON.parse(raw)));
    } catch {
      /* skip malformed */
    }
  }
  flows.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  return flows;
}

export async function getFlow(id) {
  await ensureDir();
  try {
    id = assertSafeId(id, "flow id");
    const raw = await fs.readFile(path.join(FLOWS_DIR, `${id}.json`), "utf8");
    return withFlatSteps(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function saveFlow(flow) {
  await ensureDir();
  const { ok, errors } = validateFlow(flow);
  if (!ok) {
    const err = new Error("Invalid flow: " + errors.slice(0, 8).join("; "));
    err.status = 400;
    err.details = errors;
    throw err;
  }
  const now = new Date().toISOString();
  if (flow.id) flow.id = assertSafeId(flow.id, "flow id");
  if (!flow.id) {
    // Derive a unique id from the name.
    let base = slug(flow.name);
    let id = base;
    let n = 1;
    while (await getFlow(id)) id = `${base}-${++n}`;
    flow.id = id;
    flow.createdAt = now;
  }
  flow.updatedAt = now;
  withFlatSteps(flow);
  flow.tags = Array.isArray(flow.tags) ? flow.tags : [];
  const target = flow.target || "ntr";
  if (target === "ntr" && !String(flow.appId || "").trim()) flow.appId = DEFAULT_APP_ID;
  await fs.writeFile(path.join(FLOWS_DIR, `${flow.id}.json`), JSON.stringify(flow, null, 2));
  return flow;
}

export async function deleteFlow(id) {
  try {
    id = assertSafeId(id, "flow id");
    await fs.unlink(path.join(FLOWS_DIR, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

// Move a flow into a folder (folderId = null for the top level).
export async function moveFlow(id, folderId) {
  id = assertSafeId(id, "flow id");
  if (folderId != null) folderId = assertSafeId(folderId, "folder id");
  const flow = await getFlow(id);
  if (!flow) throw new Error("flow not found");
  const target = folderId ?? null;
  if (target != null) {
    const folders = await readFolders();
    if (!folders.some((f) => f.id === target)) throw new Error("target folder not found");
  }
  flow.folderId = target;
  return saveFlow(flow);
}

// Copy a flow into a folder (folderId = null for the top level). The copy is a
// fresh flow with its own id, so editing it never touches the original — that's
// the point: a Regression folder holds its own snapshot of a test.
export async function copyFlow(id, { folderId, name } = {}) {
  id = assertSafeId(id, "flow id");
  if (folderId != null) folderId = assertSafeId(folderId, "folder id");
  const src = await getFlow(id);
  if (!src) throw new Error("flow not found");
  const target = folderId ?? null;
  if (target != null) {
    const folders = await readFolders();
    if (!folders.some((f) => f.id === target)) throw new Error("target folder not found");
  }
  // Keeping the name is what you want when copying into another folder (a
  // Regression folder holding "Full Enrollment Process (ES)"); saveFlow gives the
  // copy its own id, so nothing collides.
  const copyName = String(name || "").trim() || src.name;

  // Copying the same test into a folder twice only makes duplicates: saveFlow would
  // mint a second id and you would end up with two identically named entries (that
  // is where the "-2" ids came from). A flow of this name already sitting in the
  // target is reported as skipped instead — renaming the copy still goes through.
  const existing = (await listFlows()).find(
    (f) => (f.folderId ?? null) === target && sameName(f.name, copyName)
  );
  if (existing) return { skipped: true, name: copyName, folderId: target, existingId: existing.id };

  const { id: _id, createdAt, updatedAt, ...rest } = src;
  return saveFlow({ ...rest, name: copyName, folderId: target });
}

// Flow names are user text, so compare them the way a person reads them.
const sameName = (a, b) =>
  String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

// ---------- Folders ----------
// Folders are stored as a flat array in _folders.json; nesting is expressed via parentId.
async function readFolders() {
  await ensureDir();
  try {
    const raw = await fs.readFile(FOLDERS_FILE, "utf8");
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeFolders(folders) {
  await ensureDir();
  await fs.writeFile(FOLDERS_FILE, JSON.stringify(folders, null, 2));
}

// True if `candidateId` is `ancestorId` itself or nested somewhere beneath it.
function isSelfOrDescendant(folders, candidateId, ancestorId) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  let cur = candidateId;
  while (cur != null) {
    if (cur === ancestorId) return true;
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

export async function listFolders() {
  return readFolders();
}

async function createFolderUnlocked({ name, parentId = null } = {}) {
  const folders = await readFolders();
  const nm = String(name || "").trim() || "New folder";
  const parent = parentId ?? null;
  if (parent != null && !folders.some((f) => f.id === parent))
    throw new Error("parent folder not found");
  const ids = new Set(folders.map((f) => f.id));
  let base = slug(nm);
  let id = base;
  let n = 1;
  while (ids.has(id)) id = `${base}-${++n}`;
  const now = new Date().toISOString();
  const folder = { id, name: nm, parentId: parent, createdAt: now, updatedAt: now };
  folders.push(folder);
  await writeFolders(folders);
  return folder;
}

async function updateFolderUnlocked(id, patch = {}) {
  id = assertSafeId(id, "folder id");
  const folders = await readFolders();
  const folder = folders.find((f) => f.id === id);
  if (!folder) throw new Error("folder not found");
  if (patch.name != null) {
    const nm = String(patch.name).trim();
    if (nm) folder.name = nm;
  }
  if ("parentId" in patch) {
    const newParent = patch.parentId ?? null;
    if (newParent != null) {
      if (!folders.some((f) => f.id === newParent)) throw new Error("parent folder not found");
      if (isSelfOrDescendant(folders, newParent, id))
        throw new Error("cannot move a folder into itself or one of its subfolders");
    }
    folder.parentId = newParent;
  }
  folder.updatedAt = new Date().toISOString();
  await writeFolders(folders);
  return folder;
}

// Deleting a folder never destroys its contents: subfolders and flows are
// lifted up to the deleted folder's own parent.
async function deleteFolderUnlocked(id) {
  id = assertSafeId(id, "folder id");
  const folders = await readFolders();
  const folder = folders.find((f) => f.id === id);
  if (!folder) return false;
  const parentId = folder.parentId ?? null;

  for (const f of folders) if ((f.parentId ?? null) === id) f.parentId = parentId;
  await writeFolders(folders.filter((f) => f.id !== id));

  const flows = await listFlows();
  for (const fl of flows) {
    if ((fl.folderId ?? null) === id) {
      fl.folderId = parentId;
      await saveFlow(fl);
    }
  }
  return true;
}

export async function createFolder(input) { return withFoldersLock(() => createFolderUnlocked(input)); }
export async function updateFolder(id, patch) { return withFoldersLock(() => updateFolderUnlocked(id, patch)); }
export async function deleteFolder(id) { return withFoldersLock(() => deleteFolderUnlocked(id)); }

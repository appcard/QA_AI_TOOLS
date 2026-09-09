// File-backed pools of phone numbers. Each pool owns a numeric range and a saved
// cursor; allocating hands out the next number and persists the cursor, so every
// run gets a value that was never used before (even across restarts).
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeId, slug } from "./safe-id.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FLOWS_DIR = path.join(__dirname, "..", "flows");
const POOLS_FILE = path.join(FLOWS_DIR, "_number-pools.json");

// Serialize all read-modify-write ops so concurrent runs cannot hand out the same number.
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

async function readAll() {
  try {
    const arr = JSON.parse(await fs.readFile(POOLS_FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function writeAll(list) {
  await fs.mkdir(FLOWS_DIR, { recursive: true });
  await fs.writeFile(POOLS_FILE, JSON.stringify(list, null, 2));
}

function digits(v) {
  const s = String(v ?? "").replace(/\D+/g, "");
  return s || "";
}

function padLen(pool) {
  return Math.max(String(pool.start).length, String(pool.end).length);
}

export async function listPools() {
  const list = await readAll();
  list.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  return list;
}

async function savePoolUnlocked(input) {
  const list = await readAll();
  const now = new Date().toISOString();
  const name = String(input.name || "").trim() || "Number pool";
  const start = digits(input.start);
  const end = digits(input.end);
  if (!start || !end) throw new Error("start and end are required");
  if (Number(end) < Number(start)) throw new Error("end must be >= start");

  if (input.id) input.id = assertSafeId(input.id, "pool id");
  const existing = input.id && list.find((p) => p.id === input.id);
  if (existing) {
    existing.name = name;
    existing.start = start;
    existing.end = end;
    if (typeof existing.next !== "number" || existing.next < Number(start)) existing.next = Number(start);
    existing.updatedAt = now;
    await writeAll(list);
    return existing;
  }
  const ids = new Set(list.map((p) => p.id));
  let base = slug(name), id = base, n = 1;
  while (ids.has(id)) id = `${base}-${++n}`;
  const pool = { id, name, start, end, next: Number(start), createdAt: now, updatedAt: now };
  list.push(pool);
  await writeAll(list);
  return pool;
}

async function deletePoolUnlocked(id) {
  id = assertSafeId(id, "pool id");
  const list = await readAll();
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) return false;
  await writeAll(next);
  return true;
}

async function resetPoolUnlocked(id) {
  id = assertSafeId(id, "pool id");
  const list = await readAll();
  const pool = list.find((p) => p.id === id);
  if (!pool) throw new Error("pool not found");
  pool.next = Number(pool.start);
  pool.updatedAt = new Date().toISOString();
  await writeAll(list);
  return pool;
}

async function allocateUnlocked(id) {
  id = assertSafeId(id, "pool id");
  const list = await readAll();
  const pool = list.find((p) => p.id === id);
  if (!pool) throw new Error(`number pool "${id}" not found`);
  const startN = Number(pool.start);
  const endN = Number(pool.end);
  let cur = typeof pool.next === "number" ? pool.next : startN;
  if (cur < startN) cur = startN;
  if (cur > endN) throw new Error(`number pool "${pool.name}" is exhausted (range ${pool.start}–${pool.end})`);
  const value = String(cur).padStart(padLen(pool), "0");
  pool.next = cur + 1;
  pool.updatedAt = new Date().toISOString();
  await writeAll(list);
  return value;
}


export async function savePool(input) { return withLock(() => savePoolUnlocked(input)); }
export async function deletePool(id) { return withLock(() => deletePoolUnlocked(id)); }
export async function resetPool(id) { return withLock(() => resetPoolUnlocked(id)); }
export async function allocate(id) { return withLock(() => allocateUnlocked(id)); }

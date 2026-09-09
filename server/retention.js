// Prune old run directories so disks don't fill with phones/screenshots.
import fs from "node:fs/promises";
import path from "node:path";

/** Keep the newest `keepMax` run folders (by mtime). Never deletes a runId in `protect`. */
export async function pruneRuns(runsDir, { keepMax = 50, protect = new Set() } = {}) {
  const max = Math.max(1, Number(keepMax) || 50);
  let entries;
  try {
    entries = await fs.readdir(runsDir, { withFileTypes: true });
  } catch {
    return { removed: 0, kept: 0 };
  }
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (protect.has(e.name)) continue;
    const full = path.join(runsDir, e.name);
    let mtime = 0;
    try {
      const st = await fs.stat(full);
      mtime = st.mtimeMs;
    } catch { continue; }
    dirs.push({ name: e.name, full, mtime });
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  const doomed = dirs.slice(max);
  let removed = 0;
  for (const d of doomed) {
    try {
      await fs.rm(d.full, { recursive: true, force: true });
      removed++;
    } catch { /* ignore */ }
  }
  return { removed, kept: dirs.length - removed };
}

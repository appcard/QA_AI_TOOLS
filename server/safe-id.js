// Shared id sanitizer for file-backed stores (flows, screens, pools, folders).
// Rejects path traversal and anything outside a tight slug charset.

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

/** @returns {string} trimmed id */
export function assertSafeId(id, label = "id") {
  const s = String(id ?? "").trim();
  if (!SAFE_ID.test(s)) {
    throw new Error(`invalid ${label}: use letters, digits, _ or - only (got "${s.slice(0, 40)}")`);
  }
  if (s.includes("..") || s.includes("/") || s.includes("\\")) {
    throw new Error(`invalid ${label}: path separators not allowed`);
  }
  return s;
}

export function isSafeId(id) {
  try {
    assertSafeId(id);
    return true;
  } catch {
    return false;
  }
}

/** Slugify a display name into a safe id base. */
export function slug(name) {
  return (
    String(name ?? "")
      .toLowerCase()
      .replace(/[^\w]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "item"
  );
}

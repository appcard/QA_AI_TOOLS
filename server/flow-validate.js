// Lightweight flow validation (no Zod dependency). Used on save.
export const STEP_TYPES = [
  "launchApp",
  "forceStop",
  "tap",
  "tapText",
  "tapId",
  "tapDesc",
  "tapIfPresent",
  "tapWhilePresent",
  "scrollTo",
  "inputText",
  "enterNumber",
  "pressKey",
  "swipe",
  "wait",
  "waitForScreen",
  "waitForUrl",
  "waitForText",
  "waitForId",
  "waitForDesc",
  "assertVisible",
  "assertNotVisible",
  "assertMatches",
  "screenshot",
  "abCapture",
  "screenGuard",
  "checkDeviceBranch",
  "provisionDevice"
];

const STEP_SET = new Set(STEP_TYPES);

function isObj(v) { return v && typeof v === "object" && !Array.isArray(v); }

function checkStep(step, path, errors) {
  if (!isObj(step)) {
    errors.push(`${path}: step must be an object`);
    return;
  }
  if (!step.type || typeof step.type !== "string") {
    errors.push(`${path}: missing type`);
    return;
  }
  if (!STEP_SET.has(step.type)) {
    errors.push(`${path}: unknown step type "${step.type}"`);
  }
  // Soft field checks — catch obvious mistakes without blocking legacy quirks.
  if (["tapText","tapId","tapDesc","tapWhilePresent","scrollTo","waitForText","waitForId","waitForDesc","inputText","enterNumber","assertVisible","assertNotVisible","abCapture"].includes(step.type)) {
    if (step.value == null || String(step.value).trim() === "") {
      errors.push(`${path}: "${step.type}" requires value`);
    }
  }
  if (step.type === "provisionDevice") {
    if (step.branchId == null || String(step.branchId).trim() === "") errors.push(`${path}: "provisionDevice" requires branchId`);
    if (!step.jbrain && (step.laneId == null || String(step.laneId).trim() === "")) errors.push(`${path}: "provisionDevice" requires laneId (or jbrain)`);
  }
  if (step.type === "checkDeviceBranch" && step.mode && !["current", "relaunch", "wait"].includes(step.mode)) {
    errors.push(`${path}: "checkDeviceBranch" mode must be current, relaunch or wait`);
  }
  if (step.type === "tap" && (step.x == null || step.y == null)) {
    errors.push(`${path}: tap requires x and y`);
  }
  if (step.type === "wait" && step.ms == null && step.wait == null) {
    // engine accepts ms; some older use wait — warn only if both missing
    if (typeof step.ms !== "number") errors.push(`${path}: wait requires numeric ms`);
  }
  if (step.type === "swipe") {
    for (const k of ["x1","y1","x2","y2"]) {
      if (step[k] == null) errors.push(`${path}: swipe requires ${k}`);
    }
  }
}

function walkSteps(steps, base, errors) {
  if (!Array.isArray(steps)) {
    errors.push(`${base}: must be an array`);
    return;
  }
  steps.forEach((s, i) => checkStep(s, `${base}[${i}]`, errors));
}

/** @returns {{ ok: boolean, errors: string[] }} */
export function validateFlow(flow) {
  const errors = [];
  if (!isObj(flow)) return { ok: false, errors: ["flow must be an object"] };
  if (!flow.name || !String(flow.name).trim()) errors.push("name is required");
  if (flow.target && !["ntr", "web"].includes(flow.target)) {
    errors.push(`target must be "ntr" or "web" (got "${flow.target}")`);
  }
  if (Array.isArray(flow.screens) && flow.screens.length) {
    flow.screens.forEach((sc, i) => {
      if (!isObj(sc)) {
        errors.push(`screens[${i}] must be an object`);
        return;
      }
      if (!sc.name) errors.push(`screens[${i}].name is required`);
      walkSteps(sc.steps || [], `screens[${i}].steps`, errors);
    });
  } else {
    walkSteps(flow.steps || [], "steps", errors);
  }
  if (flow.variables != null) {
    if (!Array.isArray(flow.variables)) errors.push("variables must be an array");
    else {
      flow.variables.forEach((v, i) => {
        if (!isObj(v) || !v.name) errors.push(`variables[${i}]: name is required`);
      });
    }
  }
  return { ok: errors.length === 0, errors };
}


const MATCH_BY = new Set(["text", "id", "desc"]);

function checkMatch(m, path, errors) {
  if (!m || typeof m !== "object") {
    errors.push(path + ": match entry must be an object");
    return;
  }
  if (!MATCH_BY.has(m.by)) errors.push(path + ': by must be "text"|"id"|"desc"');
  if (m.value == null || String(m.value).trim() === "") errors.push(path + ": value is required");
}

/** @returns {{ ok: boolean, errors: string[] }} */
export function validateScreen(screen) {
  const errors = [];
  if (!screen || typeof screen !== "object" || Array.isArray(screen)) {
    return { ok: false, errors: ["screen must be an object"] };
  }
  if (!String(screen.name || "").trim()) errors.push("name is required");
  if (screen.id != null && String(screen.id).trim()) {
    // id format checked by assertSafeId on write; here only type
    if (typeof screen.id !== "string") errors.push("id must be a string");
  }
  if (screen.section != null && typeof screen.section !== "string") {
    errors.push("section must be a string");
  }
  if (screen.match != null) {
    if (!Array.isArray(screen.match)) errors.push("match must be an array");
    else screen.match.forEach((m, i) => checkMatch(m, "match[" + i + "]", errors));
  }
  return { ok: errors.length === 0, errors };
}

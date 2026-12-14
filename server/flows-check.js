// Checks a whole set of flows at once — what the save-time validator can't see from
// one flow alone: an includeFlow naming a flow that doesn't exist, a {{variable}} no
// one declares or sets, and a declared variable left without a value. Pure: the
// caller reads the files (tools/validate-flows.mjs) and prints the result.
import { validateFlow } from "./flow-validate.js";
import { varsSetBy } from "./provisioning.js";

const VAR_RE = /\{\{\s*(\w+)\s*\}\}/g;

// Every {{name}} in a step's string fields.
function varsUsedIn(step) {
  const names = [];
  for (const v of Object.values(step || {})) {
    if (typeof v !== "string") continue;
    for (const m of v.matchAll(VAR_RE)) names.push(m[1]);
  }
  return names;
}

const ownScreens = (flow) => (Array.isArray(flow.screens) && flow.screens.length ? flow.screens : null);

// The steps a flow runs itself, with where each one sits (for messages).
function ownSteps(flow) {
  const screens = ownScreens(flow);
  if (!screens) return (Array.isArray(flow.steps) ? flow.steps : []).map((step, i) => ({ step, where: `steps[${i}]` }));
  return screens.flatMap((sc, si) =>
    (sc && Array.isArray(sc.steps) ? sc.steps : []).map((step, i) => ({ step, where: `screen "${sc.name || si}" step ${i + 1}` }))
  );
}

// A variable whose value is decided at run time: a number pool, a generator or a
// server environment variable. Only a literal `value` can be missing from the file.
const resolvedAtRunTime = (v) => !!(v.pool || v.type || v.env);

/**
 * @param {Map<string, object>} flowsById every flow, keyed by id (the file name)
 * @returns {{ flowId: string, level: "error"|"warning", message: string }[]}
 */
export function checkFlows(flowsById) {
  const problems = [];
  const report = (flowId, level, message) => problems.push({ flowId, level, message });

  for (const [id, flow] of flowsById) {
    const { errors } = validateFlow(flow);
    for (const e of errors) report(id, "error", e);
    if (flow.id && flow.id !== id) report(id, "error", `id "${flow.id}" does not match the file name`);

    // What this flow can read: its own variables, those of the flows it includes
    // (the run merges them in), and what steps set while running, its own or
    // included. runIf names count as uses.
    const declared = new Map();
    const setAtRunTime = new Set();
    const seen = new Set();
    const addFrom = (f, isOwn) => {
      if (seen.has(f)) return;
      seen.add(f);
      for (const v of f.variables || []) if (v && v.name && !declared.has(v.name)) declared.set(v.name, v);
      for (const { step } of ownSteps(f)) for (const n of varsSetBy(step)) setAtRunTime.add(n);
      for (const sc of ownScreens(f) || []) {
        if (!sc || !sc.includeFlow) continue;
        const inc = flowsById.get(sc.includeFlow);
        if (!inc) {
          // Reported once, by the flow that names it.
          if (isOwn) report(id, "error", `screen "${sc.name}" includes flow "${sc.includeFlow}", which does not exist`);
          continue;
        }
        if (inc === flow) {
          if (isOwn) report(id, "error", `screen "${sc.name}" includes the flow itself`);
          continue;
        }
        addFrom(inc, false);
      }
    };
    addFrom(flow, true);

    const used = new Map(); // name -> first place it is used
    for (const { step, where } of ownSteps(flow)) {
      for (const n of varsUsedIn(step)) if (!used.has(n)) used.set(n, where);
    }
    for (const sc of ownScreens(flow) || []) {
      if (sc && sc.runIf) {
        const n = String(sc.runIf).trim().replace(/^!/, "").replace(/^\{\{\s*|\s*\}\}$/g, "");
        if (n && !used.has(n)) used.set(n, `screen "${sc.name}" runIf`);
      }
    }

    for (const [name, where] of used) {
      if (declared.has(name) || setAtRunTime.has(name)) continue;
      report(id, "error", `{{${name}}} is used (${where}) but no variable declares it and no step sets it`);
    }

    // A declared literal left blank types an empty string at run time. Expected while
    // a flow waits for its test data, so only an error once the flow is approved.
    for (const v of flow.variables || []) {
      if (!v || !v.name || resolvedAtRunTime(v) || !used.has(v.name)) continue;
      if (v.value == null || String(v.value).trim() === "") {
        report(id, flow.approved ? "error" : "warning", `variable "${v.name}" has no value`);
      }
    }
  }
  return problems;
}

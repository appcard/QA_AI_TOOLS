#!/usr/bin/env node
// Checks every flow in flows/ (or --dir <folder>): the save-time validator, plus what
// only shows across flows — missing includes, undeclared {{variables}}, declared ones
// left blank. Exits 1 when any flow has an error; warnings alone exit 0.
//
//   npm run validate-flows
//   npm run validate-flows -- --dir ../some-worktree/flows
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFlows } from "../server/flows-check.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = { dir: path.join(ROOT, "flows") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir") out.dir = path.resolve(argv[++i] || "");
    else if (argv[i] === "-h" || argv[i] === "--help") out.help = true;
    else throw new Error(`unknown argument "${argv[i]}"`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: npm run validate-flows [-- --dir <flows folder>]");
    return 0;
  }
  // Underscore-prefixed files are sidecars (_folders.json, _screens.json), not flows.
  const files = (await fs.readdir(args.dir)).filter((f) => f.endsWith(".json") && !f.startsWith("_")).sort();
  const flows = new Map();
  const problems = [];
  for (const f of files) {
    const id = f.slice(0, -".json".length);
    try {
      flows.set(id, JSON.parse(await fs.readFile(path.join(args.dir, f), "utf8")));
    } catch (e) {
      problems.push({ flowId: id, level: "error", message: `not valid JSON: ${e.message}` });
    }
  }
  problems.push(...checkFlows(flows));

  const byFlow = new Map();
  for (const p of problems) (byFlow.get(p.flowId) || byFlow.set(p.flowId, []).get(p.flowId)).push(p);
  for (const [id, list] of [...byFlow].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(id);
    for (const p of list) console.log(`  ${p.level === "error" ? "error  " : "warning"} ${p.message}`);
  }
  const errors = problems.filter((p) => p.level === "error").length;
  const warnings = problems.length - errors;
  const bad = new Set(problems.filter((p) => p.level === "error").map((p) => p.flowId)).size;
  console.log(`\n${files.length} flows checked: ${bad} with errors (${errors} errors), ${warnings} warnings`);
  return errors ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`validate-flows: ${e.message}`);
    process.exit(2);
  }
);

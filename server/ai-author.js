// "Write the test for me": turns a free-text testing instruction into a draft
// flow, using Claude. The draft is returned, not saved — the UI opens it in the
// editor so a person reviews it (and fixes what Claude could not know, like POS
// button positions) before pressing Save.
//
// Claude gets the catalog of existing tests (name, id, folder, target, screen
// names) up front, and reads any test in full through the get_flow tool. That is
// what makes "use test X and add Y" work: it finds X in the catalog, reads it, and
// either includes it or copies it before adding the new screens. The answer comes
// back through the submit_flow tool, which is validated with the same checks a
// normal save runs; a draft that fails goes back to Claude to fix.
//
// The API key is the ANTHROPIC_API_KEY environment variable, or the "Anthropic
// API key" field in Settings (which sets that variable).
//
// No key? It falls back to the local Claude Code CLI ("claude -p"), which uses
// the Claude subscription it is logged in with. Claude then reads tests straight
// from the flows folder with its Read tool instead of the get_flow tool.
import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateFlow } from "./flow-validate.js";

const FLOWS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "flows");

const MODEL = "claude-opus-5-5";
const MAX_TURNS = 12;

const SYSTEM = `You write automated test flows for "NTR Automation", a tool that drives an AppCard NTR Android terminal (over adb) and a web browser (Teleport -> Apache Guacamole -> the remote POS). You receive a testing instruction in plain language and produce one flow as JSON through the submit_flow tool.

## Flow format
{
  "name": "Human readable test name",
  "target": "ntr" | "web",          // default driver for the flow
  "appId": "com.appcard.androidterminal" for NTR flows, "" for web flows,
  "folderId": "<existing folder id>", // pick the best match from the catalog
  "tags": [],
  "variables": [ { "name": "x", "value": "..." , "secret"?: true } ],  // or { "name","pool":"<pool id>" } for a fresh unique phone, or { "name","env":"ENV_VAR" }
  "screens": [ Screen, ... ]
}
Screen:
{
  "name": "Short screen name",
  "target"?: "ntr" | "web",          // set it when the screen runs on a different driver than the flow's target
  "wait"?: { "type": "none" } | { "type": "fixed", "ms": 3000 } | { "type": "screen", "screenId": "<screen definition id>" },
                                      // omitted = wait for the UI to settle first. Use {"type":"none"} for web/POS screens and for screens that start with their own waitFor step.
  "optional"?: true, "optionalTimeout"?: 10000, "presentWhen"?: [ { "by":"text"|"id"|"desc", "value":"...", "exact"?: true } ],
                                      // optional = only run when the screen actually shows up
  "includeFlow"?: "<flow id>",        // a screen that is ONLY this field (plus name, optionalScreens) runs all screens of another test in place
  "optionalScreens"?: ["Screen name in the included flow"],
  "steps": [ Step, ... ]
}
Variables are used as {{name}} inside any string field of a step.

## Step types
- launchApp {appId}                       NTR: start the app. Web: navigate to the URL in appId.
- tap {x, y}                              click/tap screen coordinates (numbers or "{{var}}")
- tapText {value, exact?}                 tap the element showing this text
- tapId {value}                           tap by Android resource id (e.g. com.appcard.androidterminal:id/btn_ok)
- tapDesc {value, exact?}                 tap by content-description / aria-label (web: also input name/placeholder)
- tapIfPresent {by, value}                tap if on screen, else skip
- tapWhilePresent {by?, value}            keep tapping until it disappears
- scrollTo {by?, value, max?}             swipe until the element is visible
- inputText {value, secret?, replace?}    type into the focused field; replace:true selects existing text first
- enterNumber {value}                     tap digits on the NTR on-screen keypad
- pressKey {key}                          enter | back | tab | del | home | menu
- swipe {x1, y1, x2, y2}
- wait {ms}
- waitForText / waitForId / waitForDesc {value, exact?, timeout?}   fail if it does not appear in time
- waitForUrl {value, absent?, timeout?}   web only
- assertVisible / assertNotVisible {value, by?}
- screenshot {name}                       kebab-case name
Any step may carry "wait": <ms> to pause after it.

## Driving the POS (inside Guacamole)
The POS is a remote-desktop picture inside the browser, so text/id selectors do NOT work on it. Drive it with web-target screens using tap {x,y}, inputText and pressKey. The page is 1366x900. On the Encor POS, the menu button grid sits at columns x=620 and x=740, rows y=66,116,166,216,266; the MORE button is at (740,266) on the main menu. The numeric keypad: ENTER at (742,570). Put every POS coordinate in a variable named after the button (e.g. voidX/voidY) so a person can correct it, and add a screenshot step after each POS tap. Mention in assumptions every coordinate you guessed.

## How to work
1. Look in the catalog for any test the instruction names or depends on. Read it with get_flow before reusing it. Also read one or two existing tests similar to what you are building and follow their conventions (screen names, waits, selectors, ids).
2. "Use test X and add Y": unless the instruction says copy/duplicate, add a screen {"name": "...", "includeFlow": "<X id>"} and then the new screens, so the new test stays in sync with X. When the instruction says copy/duplicate, copy X's screens and variables verbatim and append.
3. Prefer selectors you have seen in existing tests or screen definitions over invented ones. Never invent Android resource ids; use text when you do not know an id.
4. For "validate"/"check"/"make sure" use waitFor* (with a timeout) or assert* steps.
5. Call submit_flow exactly once when done. Do not ask questions — make a reasonable choice and list it in assumptions.`;

const TOOLS = [
  {
    name: "get_flow",
    description: "Read an existing test (flow) in full, as JSON, by its id from the catalog.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string", description: "Flow id from the catalog" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_screen_definitions",
    description: "List the saved screen definitions (id, name, and the elements that identify each screen). Use for {\"wait\":{\"type\":\"screen\"}} and for known element ids.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "submit_flow",
    description: "Submit the finished test. Call exactly once, at the end.",
    input_schema: {
      type: "object",
      properties: {
        flow: { type: "object", description: "The complete flow JSON (no id field)." },
        summary: { type: "string", description: "One or two sentences: what the test does." },
        assumptions: {
          type: "array",
          items: { type: "string" },
          description: "Anything guessed or worth checking before running (coordinates, selectors, timings).",
        },
      },
      required: ["flow", "summary", "assumptions"],
      additionalProperties: false,
    },
  },
];

const textOf = (content) => content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

/**
 * @param {object} p
 * @param {string} p.instruction  the free-text testing instruction
 * @param {object} p.store        flows-store (listFlows, getFlow, listFolders)
 * @param {object} p.screensStore screens-store (listScreens)
 * @param {object[]} p.pools      number pools [{id,name}]
 * @param {(msg: string) => void} [p.onProgress]
 * @returns {Promise<{flow: object, summary: string, assumptions: string[]}>}
 */
export async function generateFlow({ instruction, store, screensStore, pools = [], onProgress = () => {} }) {
  const useCli = !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN;
  const client = useCli ? null : new Anthropic();

  const flows = await store.listFlows();
  const folders = await store.listFolders();
  const catalog = {
    folders: folders.map((f) => ({ id: f.id, name: f.name, parentId: f.parentId ?? null })),
    numberPools: pools.map((p) => ({ id: p.id, name: p.name })),
    tests: flows.map((f) => ({
      id: f.id,
      name: f.name,
      folderId: f.folderId ?? null,
      target: f.target || "ntr",
      screens: (f.screens || []).map((s) => s.name + (s.includeFlow ? ` (includes ${s.includeFlow})` : "")),
    })),
  };

  if (useCli) return generateWithCli({ instruction, catalog, flows, screensStore, onProgress });

  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: `<catalog>\n${JSON.stringify(catalog)}\n</catalog>` },
        { type: "text", text: `<instruction>\n${instruction}\n</instruction>` },
      ],
    },
  ];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    onProgress(turn === 0 ? "Reading the existing tests…" : "Working on the test…");
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      cache_control: { type: "ephemeral" },
      system: SYSTEM,
      tools: TOOLS,
      tool_choice: { type: "auto" },
      messages,
    });

    if (response.stop_reason === "refusal") throw new Error("Claude declined this request.");
    if (response.stop_reason === "max_tokens") throw new Error("The answer was cut off (too long). Try a shorter instruction.");

    messages.push({ role: "assistant", content: response.content });
    const uses = response.content.filter((b) => b.type === "tool_use");
    if (!uses.length) {
      // auto tool choice: nudge once more toward submit_flow instead of failing.
      messages.push({ role: "user", content: "Please call submit_flow with the finished test now." });
      continue;
    }

    const results = [];
    let done = null;
    for (const u of uses) {
      const input = u.input || {};
      try {
        if (u.name === "get_flow") {
          const f = await store.getFlow(String(input.id || ""));
          results.push({ type: "tool_result", tool_use_id: u.id, content: f ? JSON.stringify(f) : `No test with id "${input.id}".`, is_error: !f });
          if (f) onProgress(`Reading "${f.name}"…`);
        } else if (u.name === "get_screen_definitions") {
          const list = await screensStore.listScreens();
          results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(list.map(({ image, createdAt, updatedAt, ...s }) => s)) });
        } else if (u.name === "submit_flow") {
          const flow = input.flow;
          const check = flow && typeof flow === "object" ? validateFlow(flow) : { ok: false, errors: ["flow must be an object"] };
          const badIncludes = (flow?.screens || [])
            .filter((s) => s && s.includeFlow && !flows.some((f) => f.id === s.includeFlow))
            .map((s) => `screen "${s.name}" includes unknown test "${s.includeFlow}"`);
          const errors = [...check.errors, ...badIncludes];
          if (errors.length) {
            results.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: "Fix these and submit again:\n" + errors.join("\n") });
          } else {
            const { id, createdAt, updatedAt, steps, ...clean } = flow;
            done = {
              flow: clean,
              summary: String(input.summary || ""),
              assumptions: Array.isArray(input.assumptions) ? input.assumptions.map(String) : [],
            };
            results.push({ type: "tool_result", tool_use_id: u.id, content: "Saved as a draft." });
          }
        } else {
          results.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: `Unknown tool ${u.name}` });
        }
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: e.message });
      }
    }
    if (done) return done;
    messages.push({ role: "user", content: results });
  }
  const last = messages[messages.length - 1];
  throw new Error("Claude did not finish the test." + (last?.role === "assistant" ? " " + textOf(last.content) : ""));
}

// ---- Fallback: the local Claude Code CLI (no API key needed) ----

function findClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "claude"),
    "/usr/local/bin/claude",
    "/opt/homebrew/bin/claude",
    path.join(home, ".claude", "local", "claude"),
  ];
  return candidates.find((c) => existsSync(c)) || "claude";
}

const SUBMIT_SCHEMA = TOOLS.find((t) => t.name === "submit_flow").input_schema;

function runClaude(args, input, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // use the CLI's own login
    const child = spawn(findClaudeBin(), args, { cwd: FLOWS_DIR, env, shell: process.platform === "win32" });
    let buf = "", err = "", result = null;
    const onLine = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === "result") result = ev;
      else if (ev.type === "assistant") {
        for (const b of ev.message?.content || []) {
          if (b.type !== "tool_use") continue;
          if (b.name === "StructuredOutput") {
            // The answer is in. Take it from the stream and stop: the CLI can
            // otherwise keep going after it (seen: "Autocompact is thrashing").
            result = { structured_output: b.input, session_id: ev.session_id };
            child.kill();
            continue;
          }
          const what = b.input?.file_path ? path.basename(b.input.file_path) : b.input?.pattern || "";
          if (process.env.AI_AUTHOR_DEBUG) console.log(`  ai-author: ${b.name} ${JSON.stringify(b.input)}`);
          onProgress(`Reading ${what}…`);
        }
      }
    };
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) =>
      reject(Object.assign(new Error(
        e.code === "ENOENT"
          ? 'No Anthropic API key, and the Claude Code CLI ("claude") was not found. Install Claude Code and log in, or add the key in Settings → AI → "Anthropic API key".'
          : `Could not start Claude Code: ${e.message}`), { status: 400 })));
    child.on("close", (code) => {
      if (buf) onLine(buf);
      if (result?.structured_output) return resolve(result);
      if (!result) return reject(new Error(`Claude Code failed (exit ${code}): ${err.trim().slice(0, 500)}`));
      if (result.is_error) return reject(new Error(`Claude Code: ${result.result || result.subtype || "error"}`));
      resolve(result);
    });
    child.stdin.end(input);
  });
}

async function generateWithCli({ instruction, catalog, flows, screensStore, onProgress }) {
  const screens = (await screensStore.listScreens()).map(({ image, createdAt, updatedAt, ...s }) => s);
  const system = SYSTEM
    .replace("Read it with get_flow before reusing it.", "Read it with the Read tool (file <id>.json in the current folder) before reusing it.")
    .replace("Call submit_flow exactly once when done.", "Return the finished test as the structured output (flow, summary, assumptions). Never write or edit files.")
    + "\n\nThe screen definitions (what get_screen_definitions would return) are in <screen_definitions>.";
  const prompt =
    `<catalog>\n${JSON.stringify(catalog)}\n</catalog>\n` +
    `<screen_definitions>\n${JSON.stringify(screens)}\n</screen_definitions>\n` +
    `<instruction>\n${instruction}\n</instruction>`;
  const base = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--model", "opus",
    "--tools", "Read,Glob,Grep",
    "--allowedTools", "Read,Glob,Grep",
    "--setting-sources", "",
    "--system-prompt", system,
    "--json-schema", JSON.stringify(SUBMIT_SCHEMA),
  ];

  onProgress("Reading the existing tests (Claude Code)…");
  let res = await runClaude(base, prompt, onProgress);
  for (let attempt = 0; attempt < 3; attempt++) {
    const input = res.structured_output || (() => { try { return JSON.parse(res.result); } catch { return null; } })();
    const flow = input?.flow;
    const check = flow && typeof flow === "object" ? validateFlow(flow) : { ok: false, errors: ["flow must be an object"] };
    const badIncludes = (flow?.screens || [])
      .filter((s) => s && s.includeFlow && !flows.some((f) => f.id === s.includeFlow))
      .map((s) => `screen "${s.name}" includes unknown test "${s.includeFlow}"`);
    const errors = [...check.errors, ...badIncludes];
    if (!errors.length) {
      const { id, createdAt, updatedAt, steps, ...clean } = flow;
      return {
        flow: clean,
        summary: String(input.summary || ""),
        assumptions: Array.isArray(input.assumptions) ? input.assumptions.map(String) : [],
      };
    }
    onProgress("Fixing the draft…");
    res = await runClaude([...base, "--resume", res.session_id], "Fix these and return the test again:\n" + errors.join("\n"), onProgress);
  }
  throw new Error("Claude did not produce a valid test.");
}

// File-backed app settings that back the Settings tab (server/ops knobs that
// used to be env-var-only — see README's old "Ops knobs" table).
//
// Precedence, high to low: an OS/launcher-set env var (start.bat / start.command, a shell
// export) > settings.json (saved from the UI) > the built-in default. An
// explicit env var always wins so existing automation/CI setups that already
// set these keep working unchanged; the UI is for the normal case where none
// of that is set.
//
// FIELDS also decides which settings apply without a restart. "Live" fields
// (restart: false) are re-read from process.env at the point of use elsewhere
// in the server — index.js's requireToken/verifyClient/executeRun read
// settings.get(...) fresh on every call, and engine.js's clampTimeout() reads
// process.env directly the same way flow variables declared `env: "..."`
// always have. "Restart" fields (host, port, adbPath) are captured into a
// top-level const at module load elsewhere, same as before this file existed,
// so a change here only takes effect on the next start — the existing
// "Restart" button (POST /api/restart) covers that in one click.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMutex } from "./mutex.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const SETTINGS_FILE = path.join(ROOT, "settings.json");

export const FIELDS = [
  {
    key: "apiToken", env: "NTR_API_TOKEN", type: "string", secret: true, default: "", restart: false,
    group: "Server", label: "API token",
    help: 'Shared secret required for /api, /ws, /runs and /screen-shots. Leave blank to disable auth (only safe while bound to 127.0.0.1).',
  },
  {
    key: "host", env: "HOST", type: "string", default: "127.0.0.1", restart: true,
    group: "Server", label: "Bind address",
    help: "127.0.0.1 keeps the server reachable only from this machine. 0.0.0.0 exposes it on the LAN — set an API token first.",
  },
  {
    key: "port", env: "PORT", type: "number", default: 4477, restart: true, min: 1, max: 65535, integer: true,
    group: "Server", label: "Port",
    help: "HTTP port the server listens on.",
  },
  {
    key: "keepAliveSec", env: "NTR_KEEPALIVE_SEC", type: "number", default: 15, restart: true, min: 0, max: 3600, integer: true,
    group: "Server", label: "Keep-alive (seconds)",
    help: "How often to send one real command to each paired wireless terminal to prove the link still works. `adb devices` keeps reporting a half-open link as connected, so without this a dropped terminal only surfaces when a run fails on it. A ping that fails reconnects the terminal. 0 = off; values below 5 are treated as 5.",
  },
  {
    key: "adbPath", env: "ADB_PATH", type: "string", default: "adb", restart: true,
    group: "Server", label: "adb path",
    help: "Full path to adb (adb.exe on Windows) if it isn't already on PATH.",
  },
  {
    key: "runsKeepMax", env: "RUNS_KEEP_MAX", type: "number", default: 50, restart: false, min: 1, integer: true,
    group: "Runs", label: "Run history to keep",
    help: "Oldest run folders beyond this count are pruned automatically.",
  },
  {
    key: "runMaxMs", env: "NTR_RUN_MAX_MS", type: "number", default: 1800000, restart: false, min: 60000, integer: true,
    group: "Runs", label: "Run watchdog (ms)",
    help: 'A run still "running" past this long is force-stopped, so it can\'t hold a device\'s lock forever. 1800000 = 30 minutes.',
  },
  {
    key: "resetMode", env: "NTR_RESET_MODE", type: "string", default: "restart", restart: false,
    choices: ["restart", "clear"],
    group: "Runs", label: "Reset after each test",
    help: 'How the app is put back on the keypad after a test, for flows that do not set "resetSession" themselves. restart = force-stop and relaunch, keeping the app\'s data (the terminal stays provisioned). clear = wipe the app\'s storage and cache first (pm clear): nothing survives, JBrain client state included, but the app re-provisions on a ~20 s cold start. A flow\'s own "resetSession": "clear" or "restart" always wins.',
  },
  {
    key: "maxStepTimeoutMs", env: "NTR_MAX_STEP_TIMEOUT_MS", type: "number", default: 120000, restart: false, min: 5000, integer: true,
    group: "Runs", label: "Max step timeout (ms)",
    help: "Caps any single step's wait/assert timeout, however a flow's JSON sets it. 120000 = 2 minutes.",
  },
  {
    key: "loginPhone", env: "NTR_LOGIN_PHONE", type: "string", default: "", restart: false,
    group: "Flows", label: "Login phone",
    help: 'Phone number used by flows whose variables declare env: "NTR_LOGIN_PHONE" (e.g. "Login with existing user…").',
  },
  {
    key: "posnetUser", env: "POSNET_USER", type: "string", default: "", restart: false,
    group: "Flows", label: "Teleport username",
    help: 'Teleport/pos-net SSO username used by web flows declaring env: "POSNET_USER" (e.g. "Web - Teleport login").',
  },
  {
    key: "posnetPass", env: "POSNET_PASS", type: "string", secret: true, default: "", restart: false,
    group: "Flows", label: "Teleport password",
    help: 'Password for the Teleport username. Masked in the UI and in run logs.',
  },
  {
    key: "chromeCdp", env: "WEB_CHROME_CDP", type: "string", default: "", restart: false,
    group: "Flows", label: "Attach to Chrome (CDP URL)",
    help: 'Set to http://127.0.0.1:9222 to run web flows in a new tab of the Chrome you already have open (1Password, passkeys and existing logins all come along). That Chrome must have been started by tools/start-chrome-debug.command (macOS) or tools/start-chrome-debug.cmd (Windows) — a normally-started Chrome cannot be attached to. Or set to "chrome-beta" (or "chrome", or a profile folder path) to attach to that browser as it is open right now, after turning on chrome://inspect/#remote-debugging in it. Takes precedence over the profile dir below.',
  },
  {
    key: "virtualPasskey", env: "WEB_VIRTUAL_PASSKEY", type: "string", default: "", restart: false,
    group: "Flows", label: "Virtual passkey file",
    help: 'Path to a credential enrolled by tools/enroll-passkey.mjs (e.g. secrets/teleport-passkey.json). When set, web flows answer passkey logins from a CDP virtual authenticator - no OS passkey dialog, nothing to click. Blank = real passkey prompts, which need a human.',
  },
  {
    key: "chromeUserDataDir", env: "WEB_CHROME_USER_DATA_DIR", type: "string", default: "", restart: false,
    group: "Flows", label: "Chrome profile dir (web flows)",
    help: 'Profile folder the automation Chrome uses. Blank = ~/Library/Application Support/Google/Chrome-DebugProfile on macOS, %LOCALAPPDATA%\Google\Chrome\DebugProfile on Windows. It cannot be your normal Chrome folder — Chrome 136+ refuses remote debugging there — so install 1Password in this one once and it stays.',
  },
  {
    key: "smtpUrl", env: "NTR_SMTP_URL", type: "string", secret: true, default: "", restart: false,
    group: "Email", label: "SMTP URL",
    help: 'Where run-result mail is sent from, credentials included — e.g. smtps://you%40gmail.com:app-password@smtp.gmail.com:465 (percent-encode @ and any other special characters). Blank = no e-mail is sent. Its username is also the From address.',
  },
  {
    key: "emailTo", env: "NTR_EMAIL_TO", type: "string", default: "orena@appcard.com", restart: false,
    group: "Email", label: "Email to",
    help: "Who gets the end-of-run mail (comma-separated for several). Blank = no e-mail is sent.",
  },
  {
    key: "emailMode", env: "NTR_EMAIL_MODE", type: "string", default: "preview", restart: false,
    choices: ["preview", "send"],
    group: "Email", label: "Email mode",
    help: 'preview = never send; every run writes runs/<run>/email-preview.html (screenshots inline) to open in a browser. send = also mail it to "Email to" via the SMTP URL.',
  },
  {
    key: "anthropicApiKey", env: "ANTHROPIC_API_KEY", type: "string", secret: true, default: "", restart: false,
    group: "AI", label: "Anthropic API key",
    help: 'Used by "New with AI" to write a test from a plain-language instruction (Claude). Get one at console.anthropic.com. Stored only in settings.json on this machine.',
  },
  {
    key: "appcardAuth", env: "NTR_APPCARD_AUTH", type: "string", secret: true, default: "", restart: false,
    group: "Terminal API", label: "X-Authorization-AppCard",
    help: "Terminal auth token used to re-fetch payloads in full. Terminal builds from 0.15 print this header as block characters in their own log, so a captured request can no longer be replayed with what it carried - and the device configuration (~13KB, cut to 4KB by the Android log) is unreadable without it. Blank = replay only works on builds that log the real token.",
  },
  {
    key: "appcardPartnerKey", env: "NTR_APPCARD_PARTNER_KEY", type: "string", secret: true, default: "", restart: false,
    group: "Terminal API", label: "AppCard-Partner-API-key",
    help: "Partner key sent alongside the token above. Masked in the log the same way, so it has to be configured here too.",
  },
  {
    key: "supportToolUrl", env: "NTR_SUPPORT_TOOL_URL", type: "string", default: "http://127.0.0.1:4777", restart: false,
    group: "Provisioning", label: "Support Tool NG address",
    help: 'Where Support Tool NG (~/Desktop/Sandra) runs. The "Check which branch the terminal is on" and "Provision the terminal to a branch" steps go through it, so it must be running and signed in to PREPROD. Provisioning is preprod-only.',
  },
  {
    key: "replayHostSuffix", env: "NTR_REPLAY_HOST_SUFFIX", type: "string", default: "appcard.com", restart: false,
    group: "Runs", label: "Replay allowed hosts",
    help: "Comma-separated hostname suffixes /api/http-replay may forward captured auth headers to.",
  },
];

const FIELDS_BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

// Snapshotted before this module touches process.env, so a value the OS or
// launcher already set is never silently overridden by settings.json.
const OS_ENV_HAD = new Set(Object.keys(process.env));

// JSON.parse chokes on the UTF-8 BOM PowerShell writes (Out-File and Set-Content
// both default to one), so strip it: without this, a single stray edit of
// settings.json silently wipes *every* setting — the login phone, the SMTP
// URL, the Chrome CDP address — and the server looks like a fresh install.
// A file that exists but still won't parse gets a warning for the same reason:
// falling back to defaults in silence is indistinguishable from having none.
export function parseSettings(text) {
  try {
    const obj = JSON.parse(text.replace(/^\uFEFF/, ""));
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch (e) {
    console.warn(`settings: ignoring unparsable ${SETTINGS_FILE} (${e.message}) - using defaults`);
    return {};
  }
}

function readFileSafeSync() {
  try {
    return parseSettings(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return {}; // no file yet
  }
}

async function readFileSafe() {
  try {
    return parseSettings(await fsp.readFile(SETTINGS_FILE, "utf8"));
  } catch {
    return {}; // no file yet
  }
}

function coerce(field, raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (field.type === "number") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return String(raw).trim();
}

function applyToProcessEnv(fileSettings) {
  for (const f of FIELDS) {
    if (OS_ENV_HAD.has(f.env)) continue; // explicit OS/launcher env var always wins
    const v = coerce(f, fileSettings[f.key]);
    if (v === undefined) delete process.env[f.env];
    else process.env[f.env] = String(v);
  }
}

// Runs immediately at import time (synchronously) so every other module's
// module-load-time `process.env.X` reads — adb.js's ADB_PATH, index.js's own
// HOST/PORT consts — see settings.json's saved values. This only works if
// this module is imported before those; keep the import at the top of
// server/index.js, ahead of "./adb.js".
applyToProcessEnv(readFileSafeSync());

const withLock = createMutex();

// The effective value for one field right now: OS env > settings.json >
// default. Cheap enough to call per-request for the "live" fields.
export function get(key) {
  const f = FIELDS_BY_KEY.get(key);
  if (!f) return undefined;
  const v = coerce(f, process.env[f.env]);
  return v === undefined ? f.default : v;
}

// Full view for the Settings API: every field's current effective value, plus
// enough metadata for the UI to render a form and explain itself.
export async function describe() {
  const file = await readFileSafe();
  return FIELDS.map((f) => ({
    key: f.key,
    label: f.label,
    help: f.help,
    group: f.group,
    type: f.type,
    choices: f.choices,
    secret: !!f.secret,
    restart: !!f.restart,
    default: f.default,
    value: get(f.key),
    savedValue: coerce(f, file[f.key]), // undefined = nothing explicitly saved
    envLocked: OS_ENV_HAD.has(f.env),
    envName: f.env,
  }));
}

// Apply a partial patch: { [key]: value }. null/""/undefined clears the saved
// override (falls back to the OS env var if one is set, else the default).
export async function update(patch) {
  return withLock(async () => {
    const file = await readFileSafe();
    const errors = [];
    for (const [key, raw] of Object.entries(patch || {})) {
      const f = FIELDS_BY_KEY.get(key);
      if (!f) { errors.push(`unknown setting "${key}"`); continue; }
      if (OS_ENV_HAD.has(f.env)) {
        errors.push(`"${f.label}" is set by the ${f.env} environment variable and can't be changed here`);
        continue;
      }
      if (raw === null || raw === "" || raw === undefined) { delete file[key]; continue; }
      const v = coerce(f, raw);
      if (v === undefined) { errors.push(`"${f.label}" must be a ${f.type}`); continue; }
      if (f.choices && !f.choices.includes(v)) { errors.push(`"${f.label}" must be one of: ${f.choices.join(", ")}`); continue; }
      if (f.type === "number") {
        if (f.integer && !Number.isInteger(v)) { errors.push(`"${f.label}" must be a whole number`); continue; }
        if (f.min != null && v < f.min) { errors.push(`"${f.label}" must be at least ${f.min}`); continue; }
        if (f.max != null && v > f.max) { errors.push(`"${f.label}" must be at most ${f.max}`); continue; }
      }
      file[key] = v;
    }
    if (errors.length) {
      const err = new Error(errors.join("; "));
      err.status = 400;
      throw err;
    }
    await fsp.writeFile(SETTINGS_FILE, JSON.stringify(file, null, 2));
    applyToProcessEnv(file);
    return describe();
  });
}

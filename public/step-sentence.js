// Plain-English phrasing for a flow step and for an engine error.
//
// Shared by the browser (the flow editor, the inspector and the run log all show
// stepSentence) and by the server (server/failure-report.js builds the per-test
// failure report and the mail from it). It lives here, under public/, because the
// browser has to be able to fetch it; the server just imports the same file, so
// there is one vocabulary instead of two drifting ones.

// Resource ids read as "com.appcard.androidterminal:id/tv_terms"; only the last
// part tells a human anything, and the full id is still there in the step form.
export const shortId = (v) => {
  const t = String(v ?? "");
  const i = t.indexOf(":id/");
  return i < 0 ? t : t.slice(i + 4);
};

const q = (v) => `"${shortId(v)}"`;

// "15000" -> "15 sec". Kept in the same shape stepSentence has always used.
const secsOf = (ms) => `${Number(ms) / 1000} sec`;

export function stepSentence(s) {
  const secs = (ms, def) => secsOf(ms ?? def);
  // How a step names its target, in the words a tester would use.
  const target = (def = "text") => {
    const by = s.by || def;
    return by === "id" ? `the element ${q(s.value)}` : by === "desc" ? `the button described ${q(s.value)}` : `the text ${q(s.value)}`;
  };
  switch (s.type) {
    case "launchApp": return `Open the app${s.appId ? " " + s.appId : ""}`;
    case "forceStop": return `Close the app${s.appId ? " " + s.appId : ""}`;
    case "tapText": return `Tap ${q(s.value)}${s.exact ? " (exact match)" : ""}`;
    case "tapId": return `Tap the element ${q(s.value)}`;
    case "tapDesc": return `Tap the button described ${q(s.value)}`;
    case "tapIfPresent": return `Tap ${target()} — only if it is there`;
    case "assertMatches": return `Check ${target("id")} looks like ${q(s.pattern)}`;
    case "scrollTo": return `Scroll down until ${target()} is visible`;
    case "tapWhilePresent": return `Tap ${target()} again and again until it is gone`;
    case "tap": return `Tap the screen at ${s.x}, ${s.y}`;
    case "inputText": return `Type ${q(s.value)}`;
    case "enterNumber": return `Enter ${q(s.value)} on the keypad`;
    case "pressKey": return `Press the ${s.key || "back"} key`;
    case "swipe": return `Swipe from ${s.x1},${s.y1} to ${s.x2},${s.y2}`;
    case "wait": return `Wait ${secs(s.ms, 1000)}`;
    case "waitForText": return `Wait for ${q(s.value)} to appear`;
    case "waitForId": return `Wait for the element ${q(s.value)} to appear`;
    case "assertVisible": return `Check ${target()} is on screen`;
    case "assertNotVisible": return `Check ${target()} is NOT on screen`;
    case "screenshot": return `Take a screenshot${s.name ? " — " + s.name : ""}`;
    case "abCapture": return `Capture for the A/B report${s.value ? " — " + s.value : ""}`;
    case "checkDeviceBranch":
      return `Check which branch the terminal is on${s.expectBranchId ? ` — must be branch ${s.expectBranchId}` : ""}${s.expectNotBranchId ? ` — must not be branch ${s.expectNotBranchId}` : ""}${s.mode === "wait" ? " (after it restarts)" : ""}`;
    case "provisionDevice":
      return `Provision the terminal to branch ${s.branchId || "?"}${s.jbrain ? " (JBrain)" : s.laneId ? `, lane ${s.laneId}` : ""} and get a code`;
    // Synthetic (engine-injected) step for an optional screen — never authored.
    case "screenGuard": return s.runIf ? `Run "${s.screenName}" only if ${s.runIf} is set?` : `Is "${s.screenName}" showing?`;
    default: return s.type;
  }
}

// ---------- Errors ----------
// The engine throws messages written for whoever is reading a stack trace:
// `Timed out waiting for id="com.appcard.androidterminal:id/dialog_ccpa"`. What a
// person wants on a failed test is what broke, in a sentence. Every pattern below
// matches a message the engine actually throws (server/engine.js) or one adb
// reports when the terminal drops; anything unrecognised is passed through rather
// than mangled, and the raw text is always kept alongside in report.json/.txt.
//
// Ordered: the swipe and app-dialog variants carry a suffix the plainer timeout
// patterns would otherwise swallow, so they are matched first.
const PHRASINGS = [
  // --- the flow looked for something that was not there ---
  [/^No element found where \w+ [=~] "(.*)"$/, (m) => `couldn't find ${q(m[1])} on the screen`],
  [/^Timed out waiting for \w+="(.*)" — not on screen after (\d+) swipe\(s\)$/,
    (m) => `scrolled ${m[2]} time(s) looking for ${q(m[1])}, but it never appeared`],
  [/^App error dialog: "(.*?)"/, (m) => `the app showed an error: "${m[1]}"`],
  [/^Timed out waiting for \w+="(.*)"$/, (m) => `waited for ${q(m[1])} to appear, but it never did`],
  [/^Timed out waiting for URL to (contain|leave) "(.*)"$/,
    (m) => `the page never ${m[1] === "contain" ? "reached" : "left"} a URL containing "${m[2]}"`],
  [/^Expected screen "(.*)" — missing: (.*)$/,
    (m) => `the "${m[1]}" screen never loaded — ${m[2].replace(/\w+="(.*)"/, (_, v) => q(v))} was missing`],
  [/^Expected "(.*)" to be visible$/, (m) => `${q(m[1])} should have been on screen, but it wasn't`],
  [/^Expected "(.*)" NOT to be visible$/, (m) => `${q(m[1])} should have been gone, but it was still on screen`],
  [/^Expected \w+="(.*)" text "(.*)" to match \/(.*)\/$/,
    (m) => `${q(m[1])} reads "${m[2]}", which is not what was expected`],
  [/^Keypad digit "(.*)" not found on screen$/, (m) => `the keypad digit "${m[1]}" wasn't on screen`],

  // --- the terminal, not the app, is the problem ---
  [/Could not obtain UI hierarchy/, () => "couldn't read the screen from the terminal — it stopped responding"],
  [/device (?:'[^']*' )?not found|device offline|error: closed|connection reset/,
    () => "lost the connection to the terminal"],
  [/^adb .* timed out after (\d+)ms$/, (m) => `the terminal didn't answer within ${secsOf(m[1])}`],

  // --- the flow itself is out of date, not the app ---
  [/^Unknown screen "(.*)" \(not defined\)$/, (m) => `this flow expects a screen "${m[1]}" that no longer exists`],
  [/^Unknown step type "(.*)"$/, (m) => `this flow uses a step "${m[1]}" this version doesn't know`],
  [/^Unknown key "(.*)"$/, (m) => `this flow presses a key "${m[1]}" this version doesn't know`],
  [/^(\w+) requires an appId$/, (m) => `this flow's "${m[1]}" step doesn't say which app to act on`],
  [/^tap needs numeric x\/y/, () => "this flow's tap step has no valid screen coordinates"],
  [/^Invalid pattern \/(.*)\/: /, (m) => `this flow's pattern /${m[1]}/ isn't valid`],

  // --- provisioning (server/provisioning.js) ---
  [/^Expected the terminal on branch (\d+), but it is on branch (\d+)(.*)$/,
    (m) => `the terminal should be on branch ${m[1]}, but it is on branch ${m[2]}${m[3]}`],
  [/^Support Tool NG isn't answering/, () => "Support Tool NG isn't running — start it and sign in to preprod"],
  [/^Support Tool NG has no (\w+) session/, (m) => `Support Tool NG isn't signed in to ${m[1]}`],
];

/** One engine/adb error, in a sentence. Unrecognised messages pass through. */
export function humanize(message) {
  const e = String(message ?? "").trim();
  for (const [re, say] of PHRASINGS) {
    const m = re.exec(e);
    if (m) return say(m);
  }
  return shortId(e) || "no reason recorded";
}

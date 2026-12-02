// Parse uiautomator XML dumps into a flat list of nodes with usable coordinates.

const BOUNDS_RE = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/;

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // Numeric entities too: uiautomator writes a label's line break as &#10;, and
    // leaving it encoded puts a literal "&#10;" in the middle of the element text.
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));
}

// The terminal has two screens but only one Android display. The mini LCD is a
// vendor panel fed bitmaps (android.pt.MiniLcd), and the views it shows are an
// ordinary subtree inside the *same* window as the main screen, rooted here and
// laid out 0,0-480,320. So one dump carries both screens, overlapping in the same
// coordinate space — every node has to say which screen it belongs to or the two
// are indistinguishable by position.
export const MINI_ROOT_ID = "activity_main_mini_screen";

/**
 * Returns array of nodes:
 * {text, resourceId, contentDesc, className, clickable, bounds, center, screen, parentId}
 * where `screen` is "mini" for anything inside the mini-LCD subtree, else "main",
 * and `parentId` is the short resource-id of the nearest ancestor that has one —
 * the only handle on a view with no id of its own, which most icons are.
 */
export function parseNodes(xml) {
  const nodes = [];
  // Every <node …/>, <node …> and </node>, so subtree membership can be tracked.
  // Attribute values are entity-encoded, so no raw quotes appear inside them.
  const tagRe = /<node\b([^>]*?)(\/?)>|<\/node>/g;
  let depth = 0;
  let miniDepth = -1; // depth at which the mini root opened; -1 = not inside it
  const idAt = []; // idAt[d]: the nearest id among the open nodes down to depth d
  let tag;
  while ((tag = tagRe.exec(xml)) !== null) {
    if (tag[0] === "</node>") {
      depth--;
      if (miniDepth >= 0 && depth <= miniDepth) miniDepth = -1;
      continue;
    }
    const attrs = {};
    const attrRe = /([\w-]+)="([^"]*)"/g;
    let a;
    while ((a = attrRe.exec(tag[1])) !== null) {
      attrs[a[1]] = decodeEntities(a[2]);
    }
    const selfClosing = tag[2] === "/";
    const resourceId = attrs["resource-id"] || "";
    if (miniDepth < 0 && resourceId.endsWith("/" + MINI_ROOT_ID)) miniDepth = depth;

    const bm = (attrs["bounds"] || "").match(BOUNDS_RE);
    if (bm) {
      const x1 = +bm[1];
      const y1 = +bm[2];
      const x2 = +bm[3];
      const y2 = +bm[4];
      nodes.push({
        text: attrs["text"] || "",
        resourceId,
        contentDesc: attrs["content-desc"] || "",
        className: attrs["class"] || "",
        clickable: attrs["clickable"] === "true",
        enabled: attrs["enabled"] !== "false",
        bounds: { x1, y1, x2, y2 },
        center: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) },
        screen: miniDepth >= 0 ? "mini" : "main",
        parentId: (depth > 0 && idAt[depth - 1]) || "",
      });
    }
    idAt[depth] = resourceId.split("/").pop() || (depth > 0 && idAt[depth - 1]) || "";
    if (!selfClosing) depth++;
    else if (miniDepth === depth && resourceId.endsWith("/" + MINI_ROOT_ID)) miniDepth = -1; // empty mini root
  }
  return nodes;
}

// Which mini view is on the panel, worked out from the ids present in its subtree.
// Longest prefix first: mini_view_phone_verification_loading_* must not be read as
// mini_view_phone_verification_*, and mini_view_end_session_* not as mini_view_end_*.
const MINI_VIEWS = [
  ["mini_view_phone_verification_loading_", "Phone verification (loading)"],
  ["mini_view_phone_verification_", "Phone verification"],
  ["mini_view_end_transaction_", "End transaction"],
  ["mini_view_confirm_redeem_item_", "Confirm redeem"],
  ["mini_view_redeem_cash_back_", "Redeem cash back"],
  ["mini_view_email_required_", "Email required"],
  ["mini_view_end_session_", "End session"],
  ["mini_view_provisioning_", "Provisioning"],
  ["mini_view_welcome_", "Welcome"],
  ["mini_view_settings_", "Settings"],
  ["mini_view_blocker_", "Blocker"],
  ["mini_view_select_", "Select item"],
  ["mini_view_reward_", "Reward"],
  ["mini_view_status_", "Status"],
  ["mini_view_alert_", "Alert"],
  ["mini_view_email_", "Email"],
  ["mini_view_input_", "Input"],
  ["mini_view_item_", "Item"],
  ["mini_pin_", "PIN"],
];

// The Android 12 firmware builds the mini panel *without* resource-ids below
// activity_main_mini_view_frame, so the table above can never name a view there and
// the panel's own text is the only identifier. Matched against the joined text, first
// hit wins, so specific patterns come before broad ones. Every entry is a string
// observed on a real terminal (the corpus is the runs' "Mini screen:" log lines) —
// guessing at wording would name a panel wrongly, which is worse than "unknown".
// Labels are the same vocabulary as MINI_VIEWS, so a view keeps one name whichever
// way it was identified.
const MINI_TEXT_VIEWS = [
  [/credit card offer/i, "Credit card offer"],
  // The logged-in customer summary. Matched on its own rows rather than the customer's
  // name or points (which are values, not identifiers) — "500 Pts." alone would also
  // fit a reward panel, and mislabelling that one is worse than leaving it unnamed.
  [/coupons available/i, "Status"],
  [/\bopted (in|out)\b/i, "Status"],
  [/enter their birthday/i, "Birthday"],
  [/first and last name/i, "Name"],
  [/zip[\s-]?code/i, "Zip code"],
  [/valid email address/i, "Email"],
  [/customer selection/i, "Select item"],
  [/waiting for the next customer/i, "Welcome"],
  [/jbrain not connected/i, "Welcome"],
];

// Fall back to the panel's text when no id identified it. "unknown" stays the answer
// when nothing matches — callers treat it as "no name", not as a view called unknown.
function viewFromTexts(texts) {
  const joined = texts.join(" · ");
  const hit = MINI_TEXT_VIEWS.find(([re]) => re.test(joined));
  return hit ? hit[1] : "unknown";
}

/**
 * Summarise what the mini LCD is showing: {view, texts, signature}, or null when
 * the tree has no mini subtree at all (a screen that hides it, or a non-NTR app).
 * `signature` changes exactly when the panel's content changes, so callers can
 * report a transition without re-reporting every poll.
 */
export function describeMiniScreen(nodes) {
  const mini = nodes.filter((n) => n.screen === "mini");
  if (!mini.length) return null;
  const ids = mini.map((n) => n.resourceId.split("/").pop()).filter(Boolean);
  const hit = MINI_VIEWS.find(([prefix]) => ids.some((id) => id.startsWith(prefix)));
  // Zero-sized nodes are the GONE placeholders the layout keeps around; their text
  // is stale and would make the signature flap.
  const texts = mini
    .filter((n) => n.text && n.bounds.x2 > n.bounds.x1 && n.bounds.y2 > n.bounds.y1)
    .map((n) => n.text.replace(/\s+/g, " ").trim());
  const view = hit ? hit[1] : viewFromTexts(texts);
  return { view, texts, signature: `${view}|${texts.join("|")}` };
}

/**
 * The mini panel packaged for a *capture*: what it shows plus the nodes needed to
 * draw it, since adb cannot photograph this panel (see the header) — a screenshot
 * of the terminal is only half of what the customer saw.
 *
 * Returns {mini, note}. `mini` is null when the current window carries no mini
 * subtree, and `note` then says why: "the panel is blank" and "the panel isn't in
 * this dump" look identical downstream otherwise.
 */
export function miniSnapshot(nodes) {
  const mini = describeMiniScreen(nodes);
  if (mini) {
    return {
      mini: {
        view: mini.view,
        texts: mini.texts,
        // Only what a renderer needs: where each view sits, what it says, and enough
        // to look its styling up (its own id, or the nearest ancestor's).
        nodes: nodes
          .filter((n) => n.screen === "mini")
          .map(({ text, resourceId, className, bounds, parentId, enabled }) =>
            ({ text, resourceId, className, bounds, parentId, enabled })),
      },
      note: null,
    };
  }
  // uiautomator dumps only the top window, so with a dialog up the mini subtree —
  // which lives in the activity underneath — is simply not there to read.
  const dialog = nodes.some((n) => n.resourceId === "android:id/parentPanel");
  return {
    mini: null,
    note: dialog
      ? "not in this dump — a dialog is on top, and uiautomator sees only the top window"
      : "no mini-LCD subtree in the current window",
  };
}

// The class uiautomator would report: a custom view answers with the framework
// widget it extends, and the renderer keys on those names.
function dumpClass(cls) {
  const short = cls.split(".").pop();
  if (/Image/.test(short)) return /Button/.test(short) ? "android.widget.ImageButton" : "android.widget.ImageView";
  if (/Button/.test(short)) return "android.widget.Button";
  if (/EditText/.test(short)) return "android.widget.EditText";
  if (/Text/.test(short)) return "android.widget.TextView";
  return cls;
}

/**
 * The mini panel's layout out of `dumpsys activity top`, for when a full-screen
 * window hides it from accessibility (see readMini). Same {mini, note} shape as
 * miniSnapshot, with `mini.layoutOnly` set: the dump says where every visible view
 * sits but not what it says, so text views come back empty with `textUnknown` —
 * the renderer draws those as bars rather than leaving holes or guessing a string.
 *
 * A view line reads `Class{hash flags flags l,t-r,b #id app:id/name}`, nested by
 * indent, bounds relative to the parent. `window` is the size of the activity's own
 * window (the view under its DecorView), which is what a dialog has to match to cover it.
 */
export function miniLayoutSnapshot(dump) {
  const lineRe = /^(\s*)(\S+?)\{[0-9a-f]+ (\S+) \S+ (-?\d+),(-?\d+)-(-?\d+),(-?\d+)(?: #[0-9a-f]+ (\S+?))?(?: [^}]*)?\}/;
  const nodes = [];
  const open = []; // the ancestors of the current line: {indent, x, y, id}
  let rootIndent = -1;
  let hiddenBelow = -1; // indent of an invisible view whose subtree is being skipped
  let window = null;
  let atWindowTop = false; // the next view line is a window's outermost view
  for (const line of dump.split(/\r?\n/)) {
    const m = lineRe.exec(line);
    if (!m) {
      // "DecorView@266d36b[MainActivity]" heads each hierarchy, without bounds.
      if (rootIndent < 0 && /^\s*DecorView@/.test(line)) atWindowTop = true;
      continue;
    }
    const indent = m[1].length;
    const id = m[8] || "";
    if (rootIndent < 0) {
      // The dump lists every task's top activity; the hierarchy last opened before
      // the panel is the one it lives in.
      if (atWindowTop) window = { w: +m[6] - +m[4], h: +m[7] - +m[5] };
      atWindowTop = false;
      if (!id.endsWith("/" + MINI_ROOT_ID)) continue;
      rootIndent = indent;
    } else if (indent <= rootIndent) break; // left the mini subtree
    if (hiddenBelow >= 0 && indent > hiddenBelow) continue;
    hiddenBelow = -1;
    // uiautomator leaves out what is not shown; so does this.
    if (m[3][0] !== "V") { hiddenBelow = indent; continue; }

    while (open.length && open[open.length - 1].indent >= indent) open.pop();
    const parent = open[open.length - 1];
    // The panel's root is the origin of its own 480x320 space.
    const x1 = parent ? parent.x + +m[4] : 0;
    const y1 = parent ? parent.y + +m[5] : 0;
    const x2 = x1 + (+m[6] - +m[4]);
    const y2 = y1 + (+m[7] - +m[5]);
    const className = dumpClass(m[2]);
    const isText = /\.(TextView|Button|EditText)$/.test(className);
    // The one label that is the same on every panel: the end-session tab's.
    const text = /\.CloseButton$/.test(m[2]) ? "X" : "";
    nodes.push({
      text,
      resourceId: id,
      className,
      bounds: { x1, y1, x2, y2 },
      parentId: (parent && parent.id) || "",
      enabled: m[3][2] === "E",
      screen: "mini",
      ...(isText && !text ? { textUnknown: true } : {}),
    });
    open.push({ indent, x: x1, y: y1, id: id.split("/").pop() || (parent && parent.id) || "" });
  }
  if (!nodes.length) return { mini: null, note: "no mini-LCD subtree in the activity's view dump" };
  const { view } = describeMiniScreen(nodes);
  return {
    mini: { view, texts: [], layoutOnly: true, nodes: nodes.map(({ screen, ...n }) => n) },
    note: "layout only — a full-screen window hides the panel's text",
    window,
  };
}

/**
 * What the panel says about the lane's JBrain link: "up", "down", or null when the
 * panel isn't showing the welcome screen (the only screen that reports it). The app
 * announces this nowhere else — not in the main screen's tree, not in logcat beyond
 * its telemetry payload — so the mini panel is the only readable source.
 */
export function jbrainState(mini) {
  const text = mini ? mini.texts.join(" · ") : "";
  if (/jbrain not connected/i.test(text)) return "down";
  if (/jbrain connected/i.test(text)) return "up";
  return null;
}

/**
 * One line describing what the mini panel is showing. Long enough that a changed
 * value (points, a name) shows up rather than hiding past a cut — callers report a
 * change only when this string changes, so anything it omits is a change nobody
 * could have seen anyway.
 */
export function miniSummary(mini, max = 100) {
  if (!mini) return "";
  const all = mini.texts.join(" · ");
  return all.length <= max ? all : all.slice(0, max - 1).trimEnd() + "…";
}

/** Find a node by strategy. Returns node or null. */
export function findNode(nodes, { by, value, exact = false }) {
  const field = by === "text" ? "text" : by === "id" ? "resourceId" : by === "desc" ? "contentDesc" : null;
  if (field == null) return null;

  const matches = nodes.filter((n) => {
    const v = n[field];
    if (!v) return false;
    return exact ? v === value : v.includes(value);
  });
  if (!matches.length) return null;

  // Prefer an *exact* match even in substring mode: a key labeled exactly "3"
  // must win over a field that merely contains "3" (e.g. the phone-number box
  // showing "413-2"). Otherwise a clickable input field steals digit taps once
  // it holds that digit. Then, among the chosen set, prefer a clickable node.
  const exactMatches = matches.filter((n) => n[field] === value);
  const pool = exactMatches.length ? exactMatches : matches;
  return pool.find((n) => n.clickable) || pool[0] || null;
}

/** True if any node matches (used for asserts / waits). */
export function nodeExists(nodes, opts) {
  return findNode(nodes, opts) !== null;
}

/**
 * A stable string fingerprint of a parsed tree, used to detect when the screen
 * has stopped changing between polls (see engine.waitForStable). It compares
 * exactly the fields the engine acts on, so it works for any driver whose
 * dumpTree() yields this node shape — not just the raw uiautomator XML.
 */
export function treeSignature(nodes) {
  return JSON.stringify(
    nodes.map((n) => [n.text, n.resourceId, n.contentDesc, n.className, n.clickable, n.bounds.x1, n.bounds.y1, n.bounds.x2, n.bounds.y2])
  );
}

/**
 * Find the best element under a screen point. Prefers the smallest node that has
 * a usable selector; falls back to the smallest node overall.
 */
export function findNodeAtPoint(nodes, x, y) {
  const hits = nodes.filter(
    (n) => x >= n.bounds.x1 && x <= n.bounds.x2 && y >= n.bounds.y1 && y <= n.bounds.y2
  );
  if (!hits.length) return null;
  const area = (n) => (n.bounds.x2 - n.bounds.x1) * (n.bounds.y2 - n.bounds.y1);
  const withSelector = hits.filter((n) => n.text || n.resourceId || n.contentDesc);
  const pool = withSelector.length ? withSelector : hits;
  pool.sort((a, b) => area(a) - area(b));
  return pool[0];
}

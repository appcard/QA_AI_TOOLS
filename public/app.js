// stepSentence lives in step-sentence.js so the server's failure report speaks
// the same plain English the editor and the run log do.
import { stepSentence } from "./step-sentence.js";

// ---------- State ----------
const state = {
  devices: [],
  deviceNames: [], // user-given names, keyed by hardware serial (see loadDeviceNames)
  activeSerial: "",
  flows: [],
  folders: [],
  flowFilter: "", // search query for the Flows sidebar list
  runFilter: "", // search query for the Run sidebar list
  expandedFolders: new Set(),
  editingFolderId: null,
  drag: null, // { type: "flow" | "folder", id }
  current: null, // flow being edited
  editingStepIndex: null,
  currentRunId: null,
  runFlowSelection: new Set(),
  flowSelection: new Set(), // flows ticked in the Flows tree, for copying to a folder
  timings: {}, // per-flow {lastMs, avgMs, samples, recent[]} from the run history
  history: [], // last fetched /api/runs, so the two history views need no refetch
  historyByTest: false, // History tab: roll the runs up per test instead of listing them
  home: true, // landing page: welcome text only, no flow list beside it
  screens: [], // reusable assertion targets
  editingScreen: null,
  screenSections: [], // section-name registry
  sectionFilter: null, // null = all, "__ungrouped__" = no section, else a section name
  screenLang: "en", // language shown in the screen editor (en | es)
  pools: [], // number pools
  validation: { flows: {}, screens: {} }, // id -> { ok, errors } from /api/validate/*
  editingPoolId: null,
  // live logcat: pkg = package filter (null/"" = all apps), pids = resolved processes for it
  // mode: which of the three views is on screen — see setLogMode.
  //   actions = curated timeline, app = raw log for one package, full = raw log for the device
  // clockOffset: host-clock ms minus device-clock ms, learned from the live stream so
  //   log-derived and run-derived entries can share one timeline (see noteDeviceClock).
  logs: { streaming: false, lines: [], levelFilter: "I", textFilter: "", autoscroll: true, pkg: "", pids: [],
          exclude: "System.out, MALI, NativeCrypto, Glide, W Resources", dropped: 0, noiseCarry: false,
          mode: "actions", clockOffset: null },
  // The "User actions" timeline: one entry per thing that happened, from both the
  // flow runner and the device log. See addAction.
  actions: { items: [], pendingHttp: new Map() },
  // Backend payloads reconstructed from the app's OkHttp logging (see feedSession).
  // `expanded` holds the card titles the user has opened — cards start collapsed,
  // so the panel reads as an index rather than a wall of key/value pairs.
  session: { exchanges: [], byTid: new Map(), expanded: new Set() },
};

const SCREEN_LANGS = [["en", "English"], ["es", "Spanish"]];
// Reference-image URL for a screen in a given language (legacy `image` = en).
function screenImageUrl(screen, lang) {
  if (screen.images && screen.images[lang]) return screen.images[lang];
  if (lang === "en" && screen.image) return screen.image;
  return null;
}

// ---------- Step schema (drives the dynamic step form + summaries) ----------
const STEP_TYPES = {
  launchApp: { label: "Open the app", fields: [{ k: "appId", t: "text", ph: "leave blank for the flow's app" }] },
  forceStop: { label: "Close the app", fields: [{ k: "appId", t: "text", ph: "leave blank for the flow's app" }] },
  tapText: { label: "Tap a button or text", fields: [{ k: "value", t: "text", req: 1 }, { k: "exact", t: "check" }] },
  tapId: { label: "Tap by element id", fields: [{ k: "value", t: "text", req: 1 }, { k: "exact", t: "check" }] },
  tapDesc: { label: "Tap by content description", fields: [{ k: "value", t: "text", req: 1 }, { k: "exact", t: "check" }] },
  tapIfPresent: { label: "Tap only if it is there", fields: [{ k: "value", t: "text", req: 1 }, { k: "by", t: "select", opts: ["text", "id", "desc"] }, { k: "exact", t: "check" }] },
  assertMatches: { label: "Check text matches a pattern", fields: [{ k: "value", t: "text", req: 1, ph: "e.g. points_total" }, { k: "pattern", t: "text", req: 1, ph: String.raw`^\d{3}-\d{3}$` }, { k: "by", t: "select", opts: ["id", "text", "desc"] }, { k: "exact", t: "check" }] },
  scrollTo: { label: "Scroll until something is visible", fields: [{ k: "value", t: "text", req: 1 }, { k: "by", t: "select", opts: ["text", "id", "desc"] }, { k: "exact", t: "check" }, { k: "max", t: "num", ph: "8" }, { k: "wait", t: "num", ph: "700" }] },
  tapWhilePresent: { label: "Tap until it is gone", fields: [{ k: "value", t: "text", req: 1 }, { k: "by", t: "select", opts: ["text", "id", "desc"] }, { k: "exact", t: "check" }, { k: "max", t: "num", ph: "30" }, { k: "wait", t: "num", ph: "1500" }, { k: "whileId", t: "text", ph: "optional" }] },
  tap: { label: "Tap exact coordinates", fields: [{ k: "x", t: "num", req: 1 }, { k: "y", t: "num", req: 1 }] },
  inputText: { label: "Type text", fields: [{ k: "value", t: "text", req: 1 }] },
  enterNumber: { label: "Enter a number on the keypad", fields: [{ k: "value", t: "text", req: 1, ph: "4132300001 or {{phone}}" }] },
  pressKey: { label: "Press a hardware key", fields: [{ k: "key", t: "select", opts: ["back", "home", "enter", "tab", "del", "menu"] }] },
  swipe: { label: "Swipe", fields: [{ k: "x1", t: "num" }, { k: "y1", t: "num" }, { k: "x2", t: "num" }, { k: "y2", t: "num" }, { k: "duration", t: "num", ph: "300" }] },
  wait: { label: "Wait a few seconds", fields: [{ k: "ms", t: "num", ph: "1000" }] },
  waitForText: { label: "Wait for text to appear", fields: [{ k: "value", t: "text", req: 1 }, { k: "timeout", t: "num", ph: "10000" }, { k: "exact", t: "check" }] },
  waitForId: { label: "Wait for an element id", fields: [{ k: "value", t: "text", req: 1 }, { k: "timeout", t: "num", ph: "10000" }] },
  assertVisible: { label: "Check something is on screen", fields: [{ k: "value", t: "text", req: 1 }, { k: "by", t: "select", opts: ["text", "id", "desc"] }, { k: "exact", t: "check" }] },
  assertNotVisible: { label: "Check something is NOT on screen", fields: [{ k: "value", t: "text", req: 1 }, { k: "by", t: "select", opts: ["text", "id", "desc"] }, { k: "exact", t: "check" }] },
  screenshot: { label: "Take a screenshot", fields: [{ k: "name", t: "text", ph: "e.g. after-login" }] },
  abCapture: { label: "Capture for the A/B report", fields: [{ k: "value", t: "text", ph: "e.g. credit-card" }, { k: "wait", t: "num", ph: "0" }] },
};

// One plain-English line per step. The editor rows, the inspector and the run log
// all read this, so nobody has to decode `tapText` or a bare resource-id.// Grouping for the "Add step" dropdown: the handful of steps most flows are made
// of first, the fiddly targeting ones last. Anything missing here still shows up
// under "Other", so a new step type can never go invisible.
const STEP_GROUPS = [
  ["Common", ["tapText", "inputText", "enterNumber", "waitForText", "wait"]],
  ["Checks", ["assertVisible", "assertNotVisible", "assertMatches"]],
  ["Pictures & reports", ["screenshot", "abCapture"]],
  ["When tapping by text isn't enough", ["tapId", "tapDesc", "tapIfPresent", "tapWhilePresent", "scrollTo", "waitForId"]],
  ["Device & app", ["tap", "swipe", "pressKey", "launchApp", "forceStop"]],
];


// ---------- Utilities ----------
const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (err ? " err" : "");
  setTimeout(() => t.classList.add("hidden"), 3000);
}
function apiToken() {
  try {
    const q = new URLSearchParams(location.search).get("token");
    if (q) { localStorage.setItem("ntrApiToken", q); return q; }
    return localStorage.getItem("ntrApiToken") || "";
  } catch { return ""; }
}
async function api(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  const tok = apiToken();
  if (tok) headers.set("X-NTR-Token", tok);
  const r = await fetch(path, { ...opts, headers });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const err = new Error(body.error || r.statusText);
    err.status = r.status;
    err.details = body.details;
    throw err;
  }
  return r.headers.get("content-type")?.includes("json") ? r.json() : r;
}

function validationBanner(errors, { tone = "err" } = {}) {
  const box = el("div", "validation-banner" + (tone === "warn" ? " warn" : ""));
  box.appendChild(el("div", "validation-title", tone === "warn" ? "Validation warnings on load" : "Cannot save — fix these:"));
  const ul = document.createElement("ul");
  for (const msg of errors || []) {
    const li = document.createElement("li");
    li.textContent = msg;
    ul.appendChild(li);
  }
  box.appendChild(ul);
  return box;
}

async function checkFlow(flow) {
  return api("/api/validate/flow", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(flow || {}),
  });
}
async function checkScreen(screen) {
  return api("/api/validate/screen", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(screen || {}),
  });
}

async function refreshFlowValidations() {
  const map = {};
  await Promise.all(
    (state.flows || []).map(async (f) => {
      if (!f?.id) return;
      try { map[f.id] = await checkFlow(f); }
      catch { map[f.id] = { ok: false, errors: ["Could not validate"] }; }
    })
  );
  state.validation.flows = map;
  renderFlowList();
  if (typeof renderRunFlowList === "function") renderRunFlowList();
}

async function refreshScreenValidations() {
  const map = {};
  await Promise.all(
    (state.screens || []).map(async (s) => {
      if (!s?.id) return;
      try { map[s.id] = await checkScreen(s); }
      catch { map[s.id] = { ok: false, errors: ["Could not validate"] }; }
    })
  );
  state.validation.screens = map;
  if (typeof renderScreensGallery === "function") renderScreensGallery();
}

// ---------- Devices ----------
async function loadDevices() {
  try {
    const devices = await api("/api/devices");
    state.devices = devices;
    const sel = $("#deviceSelect");
    const online = devices.filter((d) => d.state === "device");
    const prev = state.activeSerial;
    sel.innerHTML = "";
    if (!online.length) {
      sel.appendChild(el("option", null, "No device"));
      state.activeSerial = "";
    } else {
      for (const d of online) {
        // A user-given name wins over the model, which is the same string on every
        // unit. Network-attached terminals are flagged so it is obvious which entry
        // is the cable and which is the Wi-Fi link when both are present.
        const label = (d.name || d.model || d.serial) + (isWirelessSerial(d.serial) ? " \u{1F4F6}" : "");
        const o = el("option", null, label);
        o.value = d.serial;
        o.title = `${d.model || "device"} · ${d.serial}`;
        sel.appendChild(o);
      }
      // Keep previous selection if still present, else auto-select the (single) device.
      if (online.some((d) => d.serial === prev)) sel.value = prev;
      else { state.activeSerial = online[0].serial; sel.value = online[0].serial; }
    }
    updateDeviceMeta();
    watchDeviceConfig(state.activeSerial);
  } catch (e) {
    // "Failed to fetch" is the browser giving up on this page's own server, not
    // anything adb said — labelling it "adb error" sends people to the cable.
    $("#deviceMeta").textContent = /failed to fetch|networkerror/i.test(e.message)
      ? "Server not reachable — is the NTR server still running?"
      : "adb error: " + e.message;
  }
}
function updateDeviceMeta() {
  const d = state.devices.find((x) => x.serial === state.activeSerial);
  const link = d && isWirelessSerial(d.serial) ? " · Wi-Fi" : "";
  const meta = $("#deviceMeta");
  meta.textContent = d ? `Android ${d.androidVersion || "?"} · ${d.serial}${link}` : "";
  // The model no longer shows in the dropdown once the device is named, and the
  // top bar has no room for it — so it lives in the tooltip.
  meta.title = d && d.model ? d.model : "";
  syncLiveMirror();
}

// ---------- Device names ----------
// A name belongs to the physical terminal (its hardware serial), so it holds across
// USB and Wi-Fi. Attached devices carry theirs on /api/devices; the separate list is
// for records that only kept an adb serial, such as past runs.
async function loadDeviceNames() {
  try { state.deviceNames = await api("/api/device-names"); }
  catch { state.deviceNames = []; }
}
function nameForSerial(serial) {
  if (!serial) return null;
  const live = state.devices.find((d) => d.serial === serial);
  if (live && live.name) return live.name;
  const entry = (state.deviceNames || []).find((n) => n.deviceId === serial || (n.serials || []).includes(serial));
  return entry ? entry.name : null;
}
/** How to show a device serial anywhere in the UI: "Lane 3 (192.168.1.42:5555)". */
function deviceLabel(serial) {
  const name = nameForSerial(serial);
  return name ? `${name} (${serial})` : serial;
}


// ---------- Wireless terminals (adb over TCP/IP) ----------
// A network-attached device's serial is its address, "<ip>:<port>".
const isWirelessSerial = (s) => /^[\w.:-]+:\d+$/.test(s || "");

function refreshWirelessPairHint() {
  const d = state.devices.find((x) => x.serial === state.activeSerial);
  $("#wirelessPairHint").textContent = !d
    ? "No device selected — plug the terminal in with USB and pick it in the top bar."
    : isWirelessSerial(d.serial)
      ? `${d.name || d.model || d.serial} is already on Wi-Fi.`
      : `Will pair ${d.name || d.model || d.serial} (${d.serial}). Keep the cable in until it succeeds.`;
  $("#wirelessPairName").value = d ? d.name || "" : "";
}

async function renderWirelessKnown() {
  const box = $("#wirelessKnown");
  box.innerHTML = "";
  let known = [];
  try { known = (await api("/api/wireless")).devices || []; }
  catch (e) { box.appendChild(el("div", "hint", "Could not read paired terminals: " + e.message)); return; }
  if (!known.length) {
    box.appendChild(el("div", "hint", "No paired terminals yet."));
    return;
  }
  for (const k of known) {
    const live = state.devices.find((x) => x.serial === k.serial);
    const online = live && live.state === "device";
    const row = el("div", "pool-row");
    const info = el("div", "pool-info");
    info.appendChild(el("div", "pool-name", k.name || k.model || k.serial));
    info.appendChild(el("div", "pool-sum", `${k.serial} · ${online ? "connected" : live ? live.state : "offline"}`));
    row.appendChild(info);
    const toggle = el("button", "btn small", online ? "Disconnect" : "Connect");
    toggle.onclick = () => (online ? wirelessDisconnect(k.serial, false) : wirelessConnect(k.host, k.port));
    const forget = el("button", "icon-btn", "&times;");
    forget.title = "Forget this terminal (stops auto-reconnect)";
    forget.onclick = () => wirelessDisconnect(k.serial, true);
    row.append(toggle, forget);
    box.appendChild(row);
  }
}

// Scan the LAN for terminals already in TCP mode — the fallback when a unit
// cannot be paired over USB (deployed, no cable). An open port is a candidate:
// connecting is still the thing that proves it is a terminal.
async function wirelessScan() {
  const btn = $("#wirelessScan");
  const box = $("#wirelessFound");
  const port = Number($("#wirelessPort").value.trim()) || undefined;
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "Scanning…";
  box.innerHTML = "";
  box.appendChild(el("div", "hint", "Looking for terminals on this network…"));
  try {
    const r = await api("/api/wireless/scan" + (port ? `?port=${port}` : ""));
    box.innerHTML = "";
    const found = r.devices || [];
    if (!found.length) {
      box.appendChild(el("div", "hint",
        `Nothing answering on port ${r.port}. The terminal is off, on another network, or not in TCP mode — pair it once over USB.`));
      return;
    }
    for (const f of found) {
      const row = el("div", "pool-row");
      const info = el("div", "pool-info");
      info.appendChild(el("div", "pool-name", f.name || f.model || f.ip));
      info.appendChild(el("div", "pool-sum",
        `${f.serial}${f.connected ? " · connected" : f.known ? " · paired" : ""}`));
      row.appendChild(info);
      const btnC = el("button", "btn small", f.connected ? "Connected" : "Connect");
      btnC.disabled = !!f.connected;
      btnC.onclick = () => wirelessConnect(f.ip, f.port);
      row.appendChild(btnC);
      box.appendChild(row);
    }
  } catch (e) {
    box.innerHTML = "";
    box.appendChild(el("div", "hint", "Scan failed: " + e.message));
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function wirelessPair() {
  const serial = state.activeSerial;
  if (!serial) return toast("Select the USB-connected device first", true);
  const btn = $("#wirelessPair");
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = "Pairing…";
  try {
    const r = await api("/api/wireless/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serial, name: $("#wirelessPairName").value }),
    });
    state.activeSerial = r.serial; // drive the wireless link from here on
    await loadDeviceNames();
    await loadDevices();
    $("#deviceSelect").value = r.serial;
    await renderWirelessKnown();
    toast(
      `Paired ${r.name ? `"${r.name}" ` : ""}at ${r.serial} — you can unplug the cable.` +
        (r.persisted ? " It will keep listening after a reboot." : " After a terminal reboot, re-pair over USB once.")
    );
  } catch (e) {
    toast("Pairing failed: " + e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function wirelessConnect(host, port) {
  // Called with an address from the paired list, or with nothing from the form —
  // the name field belongs to the form, so a listed terminal keeps the name it has.
  const fromForm = !host;
  const h = host || $("#wirelessHost").value.trim();
  const p = port || Number($("#wirelessPort").value.trim()) || undefined;
  if (!h) return toast("Enter the terminal's IP address", true);
  try {
    const r = await api("/api/wireless/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: h, port: p, name: fromForm ? $("#wirelessConnectName").value : "" }),
    });
    state.activeSerial = r.serial;
    await loadDeviceNames();
    await loadDevices();
    $("#deviceSelect").value = r.serial;
    await renderWirelessKnown();
    toast("Connected to " + (r.name ? `"${r.name}" (${r.serial})` : r.serial));
  } catch (e) {
    toast("Connect failed: " + e.message, true);
  }
}

async function wirelessDisconnect(serial, forget) {
  try {
    await api("/api/wireless/disconnect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serial, forget }),
    });
    await loadDevices();
    await renderWirelessKnown();
    toast(forget ? "Forgotten " + serial : "Disconnected " + serial);
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------- Terminal screenshot (both screens) ----------
// The terminal has two screens but only one Android display: screencap returns
// the main LCD, and the mini panel — a vendor surface fed bitmaps — is invisible
// to it. What that panel shows *is* an ordinary view subtree though, so the mini
// half of the image is drawn from the nodes' bounds and text. It is a wireframe,
// not a capture, and the image says so rather than passing it off as one.
const MINI_SRC = { w: 480, h: 320 }; // the mini subtree's layout box
// The panel's own colours come from the skin the terminal downloads at runtime and
// nothing readable on the device reports them — so these are sampled off the main
// screen, which wears the same skin: near-black text and indigo accents on a light
// grey-lavender ground. Tune them here if a unit's skin looks different.
const MINI_COLORS = {
  bg: "#f2f2fd",     // main screen's background
  edge: "#d9d8d6",   // its divider grey
  text: "#141414",   // its body text
  note: "#3c4aa6",   // its indigo — secondary text and our own notes
  faint: "#8084e9",  // the lighter indigo, for placeholder labels
};
// Layouts name each view's colour and font by role (see tools/mini-skin). Only some
// views carry one — the rest take the skin's default, which is the body colour here.
const MINI_ROLE_COLORS = {
  primary: MINI_COLORS.note, accent: MINI_COLORS.faint, footer: MINI_COLORS.note,
  benefit: "#e86c0c", indication: "#2ea043", indication_bad: "#e5484d",
  indication_warning: "#d29922", transparent: null,
};
const MINI_ROLE_WEIGHTS = { light: 300, regular: 400, bold: 700, heavy: 800 };
const miniFont = (style, px) =>
  `${style.font === "italic" ? "italic " : ""}${MINI_ROLE_WEIGHTS[style.font] || 400} ${px}px ${SHOT_FONT}`;
const SHOT_PAD = 24;
const SHOT_FONT = "system-ui, -apple-system, Segoe UI, sans-serif";

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("could not decode the device screenshot"));
    img.src = src;
  });
}

// Shrink until the label fits its box — a mini-panel string can be much wider
// than the view holding it once scaled, and clipped text reads as a bug.
function fitFont(ctx, text, maxW, startPx) {
  let px = Math.max(8, Math.round(startPx));
  for (; px > 8; px--) {
    ctx.font = `${px}px ${SHOT_FONT}`;
    if (ctx.measureText(text).width <= maxW) break;
  }
  ctx.font = `${px}px ${SHOT_FONT}`;
  return px;
}

// Greedy word wrap at the context's current font.
function wrapToWidth(ctx, text, maxW) {
  const lines = [];
  for (const word of String(text).split(/\s+/)) {
    const line = lines[lines.length - 1];
    if (line && ctx.measureText(line + " " + word).width <= maxW) lines[lines.length - 1] = line + " " + word;
    else lines.push(word);
  }
  return lines.length ? lines : [""];
}

// The app's own numbers for the panel's views — text sizes, gravity, padding, icon
// PNGs — pulled out of the terminal APK by tools/mini-skin/extract.mjs. Without it
// the panel is still drawn, just with guessed sizes.
const miniSkin = { views: {}, byText: {}, images: {} };
const miniIcons = {}; // drawable name -> decoded Image, once it has loaded
(async () => {
  try {
    const skin = await (await fetch("mini-skin/skin.json")).json();
    Object.assign(miniSkin, skin);
    for (const [name, file] of Object.entries(skin.images || {})) {
      const img = new Image();
      img.onload = () => (miniIcons[name] = img);
      img.src = "mini-skin/" + file;
    }
  } catch { /* not extracted on this checkout — fall back to the guessed layout */ }
})();

const miniStyleOf = (n) =>
  miniSkin.views[(n.resourceId || "").split("/").pop()] || miniSkin.byText[n.text] || {};

// One view's text, at the size and alignment the app gives it. Wrapped to the view's
// own box and shrunk only when the real size genuinely does not fit — which is what
// the panel itself does with maxLines + ellipsize.
function drawMiniText(ctx, text, box, style, px) {
  const pad = (style.padding || 0) * box.scale;
  const maxW = Math.max(8, box.w - pad * 2);
  let lines;
  for (;; px--) {
    ctx.font = miniFont(style, px);
    lines = wrapToWidth(ctx, text, maxW);
    const capped = style.maxLines ? lines.slice(0, style.maxLines) : lines;
    if (px <= 8 || (capped.length === lines.length && lines.length * px * 1.25 <= box.h - pad)) {
      lines = capped;
      break;
    }
  }
  const align = style.align || "center";
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  const tx = align === "left" ? box.x + pad : align === "right" ? box.x + box.w - pad : box.x + box.w / 2;
  const blockH = (lines.length - 1) * px * 1.25;
  const valign = style.valign || "middle";
  const ty = valign === "top" ? box.y + pad + px / 2
    : valign === "bottom" ? box.y + box.h - pad - blockH - px / 2
    : box.y + box.h / 2 - blockH / 2;
  lines.forEach((line, i) => ctx.fillText(line, tx, ty + i * px * 1.25));
}

function drawMiniPanel(ctx, x, y, w, h, mini, note) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = MINI_COLORS.bg;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = MINI_COLORS.edge;
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, w - 2, h - 2);

  if (!mini) {
    // Wrapped rather than shrunk to one line: these notes are sentences, and the
    // reason the panel is missing is the only thing there is to read here.
    ctx.fillStyle = MINI_COLORS.note;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const px = Math.max(12, Math.round(h / 16));
    ctx.font = `${px}px ${SHOT_FONT}`;
    const lines = wrapToWidth(ctx, note || "no mini-LCD subtree in the current window", w - 40);
    const top = h / 2 - ((lines.length - 1) * px * 1.35) / 2;
    lines.forEach((line, i) => ctx.fillText(line, w / 2, top + i * px * 1.35));
    ctx.restore();
    return;
  }

  // The subtree is laid out 0,0-480,320, but scale to whatever it actually
  // reports so a firmware with a different panel still lines up.
  const srcW = Math.max(MINI_SRC.w, ...mini.nodes.map((n) => n.bounds.x2));
  const srcH = Math.max(MINI_SRC.h, ...mini.nodes.map((n) => n.bounds.y2));
  const sx = w / srcW;
  const sy = h / srcH;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const n of mini.nodes) {
    const b = n.bounds;
    const bw = (b.x2 - b.x1) * sx;
    const bh = (b.y2 - b.y1) * sy;
    // Zero-sized nodes are the layout's GONE placeholders — nothing is on screen.
    if (bw <= 1 || bh <= 1) continue;
    const cx = (b.x1 * sx + b.x2 * sx) / 2;
    const cy = (b.y1 * sy + b.y2 * sy) / 2;
    const style = miniStyleOf(n);
    const box = { x: b.x1 * sx, y: b.y1 * sy, w: bw, h: bh, scale: sy };
    const icon = style.image && miniIcons[style.image];
    if (n.text) {
      // A role the layout named wins; everything else is the skin's body colour.
      const role = style.color && MINI_ROLE_COLORS[style.color];
      if (role === null) continue; // transparent: the app draws nothing here
      ctx.fillStyle = role || MINI_COLORS.text;
      // The app's own text size where the APK gave us one; otherwise fill the box.
      drawMiniText(ctx, n.text, box, style,
                   Math.round(style.textSize ? style.textSize * sy : Math.min(bh * 0.62, 30)));
    } else if (icon) {
      // A real icon out of the APK, drawn centre-inside like an ImageView would.
      const k = Math.min(bw / icon.width, bh / icon.height);
      ctx.drawImage(icon, cx - (icon.width * k) / 2, cy - (icon.height * k) / 2,
                    icon.width * k, icon.height * k);
    } else if (/Image(View|Button)$/.test(n.className)) {
      // An image with no pixels of ours — the panel loads most of them from the
      // skin it downloads, so all we have is where it sits and what it is called.
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = MINI_COLORS.faint;
      ctx.lineWidth = 1;
      ctx.strokeRect(box.x, box.y, bw, bh);
      ctx.setLineDash([]);
      const id = (n.resourceId || "").split("/").pop();
      ctx.fillStyle = MINI_COLORS.faint;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      // Only when the name actually fits — a label spilling out of its box reads
      // as a rendering bug rather than as "an icon lives here".
      if (id && bh > 14 && fitFont(ctx, id, bw - 6, Math.min(bh * 0.4, 14)) > 8) {
        ctx.fillText(id, cx, cy);
      }
    }
  }
  ctx.restore();
}

// Compose one PNG: the captured main screen above, the drawn mini panel below.
function composeShot(mainImg, shot) {
  const mainW = mainImg.naturalWidth;
  const mainH = mainImg.naturalHeight;
  const miniW = Math.min(mainW, 900);
  const miniH = Math.round((miniW * MINI_SRC.h) / MINI_SRC.w);
  const headH = 40;
  const labelH = 34;
  const width = mainW + SHOT_PAD * 2;
  const height = SHOT_PAD + headH + mainH + labelH + miniH + SHOT_PAD;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#161a22";
  ctx.fillRect(0, 0, width, height);

  const when = new Date(shot.takenAt);
  ctx.fillStyle = "#c9d2e3";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.font = `20px ${SHOT_FONT}`;
  ctx.fillText(`NTR ${deviceLabel(shot.serial)} · ${when.toLocaleString()}`, SHOT_PAD, SHOT_PAD + headH / 2);

  ctx.drawImage(mainImg, SHOT_PAD, SHOT_PAD + headH, mainW, mainH);

  const miniX = SHOT_PAD + Math.round((mainW - miniW) / 2);
  const miniY = SHOT_PAD + headH + mainH + labelH;
  ctx.fillStyle = "#8b93a7";
  ctx.font = `16px ${SHOT_FONT}`;
  const view = shot.mini ? ` — ${shot.mini.view}` : "";
  ctx.fillText(`Mini LCD${view} · drawn from the view tree (adb cannot capture this panel)`,
               miniX, miniY - labelH / 2);
  drawMiniPanel(ctx, miniX, miniY, miniW, miniH, shot.mini, shot.miniNote);
  return canvas;
}

// The mini panel on its own canvas, for showing it next to a run's screenshot.
// Drawn at 2× the panel's own resolution so the CSS-scaled result stays crisp.
function miniCanvas(mini, note, scale = 2) {
  const canvas = el("canvas");
  canvas.width = MINI_SRC.w * scale;
  canvas.height = MINI_SRC.h * scale;
  canvas.title = "Mini LCD — drawn from the view tree; adb cannot capture this panel";
  drawMiniPanel(canvas.getContext("2d"), 0, 0, canvas.width, canvas.height, mini, note);
  return canvas;
}

function downloadCanvas(canvas, name) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      const url = URL.createObjectURL(blob);
      const a = el("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      resolve();
    }, "image/png");
  });
}

async function captureScreens() {
  if (!state.activeSerial) return toast("No device selected", true);
  const btn = $("#screenshotBtn");
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "📸 …";
  try {
    const shot = await api("/api/screenshot?serial=" + encodeURIComponent(state.activeSerial));
    const canvas = composeShot(await loadImage(shot.main), shot);
    // Colons are illegal in Windows filenames, so the timestamp is dashed.
    const stamp = shot.takenAt.replace(/[:.]/g, "-").replace(/Z$/, "");
    // The device's name if it has one, else its serial — with anything illegal in a
    // filename replaced (a wireless serial is "<ip>:<port>", and that colon counts).
    const who = String(nameForSerial(shot.serial) || shot.serial).replace(/[^\w.-]+/g, "-");
    const name = `ntr-${who}-${stamp}.png`;
    await downloadCanvas(canvas, name);
    toast("Saved " + name);
  } catch (e) {
    toast("Screenshot failed: " + e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

// ---------- Flows ----------
async function loadFlows() {
  const [flows, folders, timings] = await Promise.all([
    api("/api/flows"),
    api("/api/folders"),
    // Durations are nice-to-have: a failure here must not stop the list rendering.
    api("/api/flow-timings").catch(() => ({})),
  ]);
  state.flows = flows;
  state.folders = folders;
  state.timings = timings || {};
  renderFlowList();
  renderRunFlowList();
  refreshFlowValidations(); // warn badges; does not block the list
}

// Tree helpers — flows/folders are small lists, so we just recompute on demand.
const flowById = (id) => state.flows.find((f) => f.id === id);
const childFolders = (parentId) =>
  state.folders
    .filter((f) => (f.parentId ?? null) === parentId)
    .sort((a, b) => a.name.localeCompare(b.name));
// A flow pointing at a missing folder falls back to the top level.
function flowFolderId(flow) {
  const g = flow.folderId ?? null;
  return g != null && state.folders.some((f) => f.id === g) ? g : null;
}
const folderFlows = (folderId) => state.flows.filter((f) => flowFolderId(f) === folderId);

// Case-insensitive match of a flow against a search query (name, app id, tags).
function flowMatches(flow, q) {
  if (!q) return true;
  const hay = [flow.name, flow.appId, ...(flow.tags || [])].filter(Boolean).join(" ").toLowerCase();
  return hay.includes(q);
}

// Last/average run time for a flow, as shown in the Flows tree and the Run picker.
// Absent means the flow has never finished a passing run.
function timingLabel(flowId) {
  const t = state.timings[flowId];
  if (!t || !t.samples) return "not timed yet";
  return `last ${fmtDuration(t.lastMs)} · avg ${fmtDuration(t.avgMs)} (${t.samples} run${t.samples === 1 ? "" : "s"})`;
}

// The flow's last few results as coloured squares, oldest on the left. Gives the
// Run picker an at-a-glance "is this test flaky?" without opening History.
function recentResults(flowId) {
  const recent = (state.timings[flowId] || {}).recent || [];
  if (!recent.length) return null;
  const wrap = el("span", "run-flow-runs");
  // Server sends newest first; read left-to-right as a timeline instead.
  for (const r of [...recent].reverse()) {
    const dot = el("span", "run-dot " + r.status);
    dot.title = `${r.status}${r.at ? " · " + new Date(r.at).toLocaleString() : ""}${r.durationMs != null ? " · " + fmtDuration(r.durationMs) : ""}`;
    wrap.appendChild(dot);
  }
  return wrap;
}

function renderFlowList() {
  const ul = $("#flowItems");
  ul.innerHTML = "";
  // Flows can be deleted or renamed under a stale selection — drop what is gone.
  for (const id of [...state.flowSelection]) if (!flowById(id)) state.flowSelection.delete(id);
  renderFlowSelectBar();
  const q = (state.flowFilter || "").trim().toLowerCase();
  if (q) {
    // While searching, collapse the folder tree into a flat list of matches.
    const matches = state.flows.filter((f) => flowMatches(f, q)).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    if (!matches.length) { ul.appendChild(el("li", "folder-empty", `No flows match “${state.flowFilter.trim()}”.`)); return; }
    for (const flow of matches) ul.appendChild(flowNode(flow, 0));
    return;
  }
  makeDropTarget(ul, null); // top level
  for (const folder of childFolders(null)) ul.appendChild(folderNode(folder, 0));
  for (const flow of folderFlows(null)) ul.appendChild(flowNode(flow, 0));
  if (!state.folders.length && !state.flows.length)
    ul.appendChild(el("li", "folder-empty", "No flows yet — create one or a folder."));
}

// The copy bar only exists while something is ticked.
function renderFlowSelectBar() {
  const n = state.flowSelection.size;
  $("#flowSelectBar").classList.toggle("hidden", n === 0);
  $("#flowSelectCount").textContent = `${n} selected`;
}

function folderNode(folder, depth) {
  const li = el("li", "folder-node");
  makeDropTarget(li, folder.id);

  const row = el("div", "folder-row");
  row.style.paddingLeft = 8 + depth * 14 + "px";
  row.draggable = true;
  const expanded = state.expandedFolders.has(folder.id);
  // Ticks the folder's whole subtree, so a folder can be copied in one go.
  const ids = subtreeFlowIds(folder.id);
  const picked = ids.filter((id) => state.flowSelection.has(id)).length;
  const cb = el("input");
  cb.type = "checkbox";
  cb.className = "flow-pick";
  cb.checked = ids.length > 0 && picked === ids.length;
  cb.indeterminate = picked > 0 && picked < ids.length;
  cb.disabled = ids.length === 0;
  cb.onclick = (e) => e.stopPropagation(); // don't collapse the folder
  cb.onchange = () => {
    ids.forEach((id) => (cb.checked ? state.flowSelection.add(id) : state.flowSelection.delete(id)));
    renderFlowList();
  };
  row.append(
    cb,
    el("span", "caret", expanded ? "▾" : "▸"),
    el("span", "folder-name", "📁 " + folder.name)
  );
  const count = folderFlows(folder.id).length;
  if (count) row.appendChild(el("span", "folder-count", String(count)));

  const ctrls = el("span", "folder-ctrls");
  const addBtn = el("button", "icon-btn", "＋"); addBtn.title = "New subfolder";
  addBtn.onclick = (e) => { e.stopPropagation(); openFolderModal(null, folder.id); };
  const editBtn = el("button", "icon-btn", "✎"); editBtn.title = "Rename / move";
  editBtn.onclick = (e) => { e.stopPropagation(); openFolderModal(folder); };
  const delBtn = el("button", "icon-btn", "×"); delBtn.title = "Delete folder";
  delBtn.onclick = (e) => { e.stopPropagation(); deleteFolder(folder.id); };
  ctrls.append(addBtn, editBtn, delBtn);
  row.appendChild(ctrls);

  row.onclick = () => toggleFolder(folder.id);
  row.ondragstart = (e) => {
    e.stopPropagation();
    state.drag = { type: "folder", id: folder.id };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", folder.id);
  };
  row.ondragend = () => { state.drag = null; clearDropHighlights(); };
  li.appendChild(row);

  if (expanded) {
    const kids = el("ul", "folder-children");
    const subs = childFolders(folder.id);
    const flows = folderFlows(folder.id);
    for (const sub of subs) kids.appendChild(folderNode(sub, depth + 1));
    for (const fl of flows) kids.appendChild(flowNode(fl, depth + 1));
    if (!subs.length && !flows.length) {
      const empty = el("li", "folder-empty", "empty");
      empty.style.paddingLeft = 8 + (depth + 1) * 14 + "px";
      kids.appendChild(empty);
    }
    li.appendChild(kids);
  }
  return li;
}

function flowNode(flow, depth) {
  const li = el("li", "flow-node");
  if (state.current && state.current.id === flow.id) li.classList.add("active");
  li.style.paddingLeft = 12 + depth * 14 + "px";
  li.draggable = true;
  li.title = flow.name;
  const fname = el("div", "fname");
  // Tick to build up a selection for "Copy to folder…" (same pattern as the Run
  // picker). The click is kept off the row so ticking doesn't also open the flow.
  const cb = el("input");
  cb.type = "checkbox";
  cb.className = "flow-pick";
  cb.checked = state.flowSelection.has(flow.id);
  cb.onclick = (e) => e.stopPropagation();
  cb.onchange = () => {
    cb.checked ? state.flowSelection.add(flow.id) : state.flowSelection.delete(flow.id);
    renderFlowList();
  };
  fname.appendChild(cb);
  const nameText = el("span", "flow-name-text");
  nameText.textContent = flow.name || "";
  fname.appendChild(nameText);
  const fv = state.validation?.flows?.[flow.id];
  if (fv && fv.ok === false) {
    const b = el("span", "val-badge", "!");
    b.title = (fv.errors || []).join("\n");
    fname.appendChild(b);
  }
  const dup = el("button", "btn small flow-dup", "Clone");
  dup.type = "button";
  dup.title = "\u05e9\u05db\u05e4\u05d5\u05dc \u05d4\u05d1\u05d3\u05d9\u05e7\u05d4 \u05d1\u05d0\u05d5\u05ea\u05d4 \u05ea\u05d9\u05e7\u05d9\u05d9\u05d4";
  dup.onmousedown = (e) => e.stopPropagation();
  dup.onclick = (e) => { e.stopPropagation(); openDupModal(flow.id); };
  fname.appendChild(dup);
  li.appendChild(fname);
  // App id is the same string on every NTR flow, so it only cost row height here.
  li.appendChild(el("div", "fmeta", `${flow.steps?.length || 0} steps`));
  li.appendChild(el("div", "fmeta", timingLabel(flow.id)));
  if (String(flow.diffNote || "").trim()) {
    const note = el("div", "fmeta flow-diff-mini");
    note.textContent = String(flow.diffNote).trim();
    note.title = String(flow.diffNote).trim();
    li.appendChild(note);
  }
  li.onclick = () => selectFlow(flow.id);
  li.ondragstart = (e) => {
    state.drag = { type: "flow", id: flow.id };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", flow.id);
    li.classList.add("dragging");
  };
  li.ondragend = () => { state.drag = null; li.classList.remove("dragging"); clearDropHighlights(); };
  return li;
}

function toggleFolder(id) {
  if (state.expandedFolders.has(id)) state.expandedFolders.delete(id);
  else state.expandedFolders.add(id);
  // Expand state is shared between the Flows tree and the Run picker — keep both in sync.
  renderFlowList();
  renderRunFlowList();
}

// ---------- Drag & drop ----------
function canDrop(targetFolderId) {
  const d = state.drag;
  if (!d) return false;
  if (d.type === "folder" && d.id === targetFolderId) return false; // no drop onto self
  return true;
}
function clearDropHighlights() {
  document.querySelectorAll(".drop-hover").forEach((e) => e.classList.remove("drop-hover"));
}
// Uses an enter/leave counter so hovering child elements doesn't flicker the
// highlight. Assigns on* handlers (not addEventListener) so re-rendering a
// persistent element like the root list replaces rather than stacks handlers.
function makeDropTarget(elem, targetFolderId) {
  let counter = 0;
  elem.ondragenter = (e) => {
    if (!canDrop(targetFolderId)) return;
    e.preventDefault(); e.stopPropagation();
    counter++; elem.classList.add("drop-hover");
  };
  elem.ondragover = (e) => {
    if (!canDrop(targetFolderId)) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
  };
  elem.ondragleave = (e) => {
    e.stopPropagation();
    if (--counter <= 0) { counter = 0; elem.classList.remove("drop-hover"); }
  };
  elem.ondrop = async (e) => {
    if (!canDrop(targetFolderId)) return;
    e.preventDefault(); e.stopPropagation();
    counter = 0; elem.classList.remove("drop-hover");
    const drag = state.drag;
    state.drag = null;
    if (drag) await performDrop(drag, targetFolderId);
  };
}
async function performDrop(drag, targetFolderId) {
  try {
    if (drag.type === "flow") {
      const flow = flowById(drag.id);
      if (flow && flowFolderId(flow) === targetFolderId) return; // already there
      await api("/api/flows/" + drag.id + "/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId: targetFolderId }),
      });
    } else if (drag.type === "folder") {
      if (drag.id === targetFolderId) return;
      await api("/api/folders/" + drag.id, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentId: targetFolderId }),
      });
      if (targetFolderId) state.expandedFolders.add(targetFolderId);
    }
    await loadFlows();
  } catch (e) { toast(e.message, true); }
}

// ---------- Folder modal ----------
function orderedFolders() {
  const out = [];
  const walk = (parentId, depth) => {
    for (const f of childFolders(parentId)) {
      out.push({ ...f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
function openFolderModal(folder, presetParentId) {
  state.editingFolderId = folder ? folder.id : null;
  $("#folderModalTitle").textContent = folder ? "Edit folder" : "New folder";
  $("#folderName").value = folder ? folder.name : "";

  // A folder can't be nested inside itself or its own descendants.
  const excluded = new Set();
  if (folder) {
    const collect = (id) => { excluded.add(id); childFolders(id).forEach((c) => collect(c.id)); };
    collect(folder.id);
  }
  const sel = $("#folderParent");
  sel.innerHTML = "";
  const rootOpt = el("option", null, "— None (top level) —"); rootOpt.value = "";
  sel.appendChild(rootOpt);
  for (const f of orderedFolders()) {
    if (excluded.has(f.id)) continue;
    const o = el("option", null, " ".repeat(f.depth * 3) + f.name);
    o.value = f.id;
    sel.appendChild(o);
  }
  sel.value = folder ? folder.parentId ?? "" : presetParentId ?? "";
  $("#folderModal").classList.remove("hidden");
  $("#folderName").focus();
}
async function saveFolder() {
  const name = $("#folderName").value.trim();
  if (!name) return toast("Enter a folder name", true);
  const parentId = $("#folderParent").value || null;
  try {
    if (state.editingFolderId) {
      await api("/api/folders/" + state.editingFolderId, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, parentId }),
      });
    } else {
      const created = await api("/api/folders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, parentId }),
      });
      state.expandedFolders.add(created.id);
      if (parentId) state.expandedFolders.add(parentId);
    }
    $("#folderModal").classList.add("hidden");
    await loadFlows();
    toast("Folder saved");
  } catch (e) { toast(e.message, true); }
}
// ---------- Copy flows modal ----------
// Copies are independent flows, so a folder like Regression holds its own snapshot
// of a test and editing it there never touches the original.
function openCopyModal() {
  const ids = [...state.flowSelection];
  if (!ids.length) return toast("Tick the flows you want to copy first", true);
  const single = ids.length === 1 ? flowById(ids[0]) : null;
  $("#copyModalTitle").textContent = single ? "Copy flow" : `Copy ${ids.length} flows`;
  $("#copyModalWhat").textContent = single
    ? `Copying “${single.name}”.`
    : ids.map((id) => flowById(id)?.name).filter(Boolean).join(", ");
  // Renaming only makes sense for one flow; a batch keeps each source name.
  $("#copyNameWrap").classList.toggle("hidden", !single);
  $("#copyName").value = single ? single.name : "";

  const sel = $("#copyFolder");
  sel.innerHTML = "";
  const rootOpt = el("option", null, "— None (top level) —"); rootOpt.value = "";
  sel.appendChild(rootOpt);
  for (const f of orderedFolders()) {
    const o = el("option", null, " ".repeat(f.depth * 3) + f.name);
    o.value = f.id;
    sel.appendChild(o);
  }
  $("#copyModal").classList.remove("hidden");
}
async function saveCopy() {
  const ids = [...state.flowSelection];
  const folderId = $("#copyFolder").value || null;
  const name = ids.length === 1 ? $("#copyName").value : null;
  try {
    // One request per flow — the copy endpoint takes a single id. A flow already in
    // the target folder comes back as {skipped:true} rather than becoming a
    // duplicate, so the two outcomes are counted separately.
    const made = [];
    const skipped = [];
    for (const id of ids) {
      const res = await api("/api/flows/" + id + "/copy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderId, name }),
      });
      (res && res.skipped ? skipped : made).push(res);
    }
    if (folderId) state.expandedFolders.add(folderId);
    state.flowSelection.clear();
    $("#copyModal").classList.add("hidden");
    await loadFlows();
    if (made.length === 1) await selectFlow(made[0].id);
    const parts = [];
    if (made.length) parts.push(`Copied ${made.length} flow${made.length === 1 ? "" : "s"}`);
    if (skipped.length) parts.push(`${skipped.length} already there — skipped`);
    // Nothing copied at all is worth a warning tone, not a success toast.
    toast(parts.join(" · ") || "Nothing to copy", made.length === 0);
  } catch (e) { toast(e.message, true); }
}

// A flow is the test. Duplicate keeps every stored field, lands in the same
// folder, and will not save until the similar/different note is filled in.
let dupSourceId = null;
function uniqueCopyName(src) {
  const base = String(src.name || "flow").trim() || "flow";
  const folder = src.folderId ?? null;
  const taken = new Set(
    (state.flows || [])
      .filter((f) => (f.folderId ?? null) === folder)
      .map((f) => String(f.name || "").trim().toLowerCase())
  );
  let name = base + " (copy)";
  let n = 2;
  while (taken.has(name.toLowerCase())) name = base + " (copy " + n++ + ")";
  return name;
}
function openDupModal(flowId) {
  const flow = flowById(flowId) || (state.current && state.current.id === flowId ? state.current : null);
  if (!flow) return;
  dupSourceId = flowId;
  $("#dupModalWhat").textContent = "\u05e9\u05db\u05e4\u05d5\u05dc \u05e9\u05dc \u201c" + (flow.name || flowId) + "\u201d. \u05d4\u05e2\u05d5\u05ea\u05e7 \u05d9\u05d9\u05e9\u05de\u05e8 \u05d1\u05d0\u05d5\u05ea\u05d4 \u05ea\u05d9\u05e7\u05d9\u05d9\u05d4.";
  $("#dupNote").value = "";
  $("#dupNoteErr").classList.add("hidden");
  $("#dupSave").disabled = false;
  $("#dupModal").classList.remove("hidden");
  $("#dupNote").focus();
}
function appendDiffNote(wrap, flow) {
  const text = String(flow.diffNote || "").trim();
  if (!text) return;
  const box = el("div", "flow-diff-note");
  box.appendChild(el("div", "flow-diff-label", "\u05de\u05d4 \u05d3\u05d5\u05de\u05d4 \u05d5\u05de\u05d4 \u05e9\u05d5\u05e0\u05d4"));
  const body = el("div", "flow-diff-body");
  body.textContent = text;
  box.appendChild(body);
  wrap.appendChild(box);
}
async function saveDuplicate() {
  const note = $("#dupNote").value.trim();
  if (!note) {
    $("#dupNoteErr").classList.remove("hidden");
    $("#dupNote").focus();
    return;
  }
  const id = dupSourceId;
  if (!id) return;
  const btn = $("#dupSave");
  btn.disabled = true;
  try {
    const src = await api("/api/flows/" + encodeURIComponent(id));
    const copy = JSON.parse(JSON.stringify(src));
    delete copy.id;
    delete copy.createdAt;
    delete copy.updatedAt;
    copy.name = uniqueCopyName(src);
    copy.folderId = src.folderId ?? null;
    copy.diffNote = note;
    const saved = await api("/api/flows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(copy),
    });
    $("#dupModal").classList.add("hidden");
    if (saved.folderId) state.expandedFolders.add(saved.folderId);
    await loadFlows();
    await selectFlow(saved.id);
    toast("\u05d4\u05e9\u05db\u05e4\u05d5\u05dc \u05e0\u05e9\u05de\u05e8");
  } catch (e) {
    toast(e.message || "\u05d4\u05e9\u05db\u05e4\u05d5\u05dc \u05e0\u05db\u05e9\u05dc", true);
  } finally {
    btn.disabled = false;
  }
}

// Take the ticked flows off the list for good. This is how a test leaves the
// Regression folder: its entries are independent copies, so deleting one there
// removes it from the regression suite and never touches the original.
async function removeSelected() {
  const flows = [...state.flowSelection].map(flowById).filter(Boolean);
  if (!flows.length) return toast("Tick the flows you want to remove first", true);
  const names = flows.map((f) => "  • " + f.name).join("\n");
  const n = flows.length, plural = n === 1 ? "" : "s";
  if (!confirm(`Delete ${n} flow${plural}?\n\n${names}\n\nThis cannot be undone.`)) return;
  try {
    for (const f of flows) await api("/api/flows/" + f.id, { method: "DELETE" });
    // The editor may be showing one of them — drop back to the welcome page.
    if (state.current && flows.some((f) => f.id === state.current.id)) {
      state.current = null;
      renderEditor();
    }
    state.flowSelection.clear();
    await loadFlows();
    toast(`Removed ${n} flow${plural}`);
  } catch (e) { toast(e.message, true); }
}

async function deleteFolder(id) {
  if (!confirm("Delete this folder?\nFlows and subfolders inside it move up to the parent level."))
    return;
  try {
    await api("/api/folders/" + id, { method: "DELETE" });
    state.expandedFolders.delete(id);
    await loadFlows();
    toast("Folder deleted");
  } catch (e) { toast(e.message, true); }
}
function newFlow() {
  state.home = false;
  applyHome();
  state.current = { name: "New flow", appId: "", tags: [], screens: [{ name: "Screen 1", steps: [] }] };
  renderEditor();
  renderFlowList();
}
async function selectFlow(id) {
  state.home = false;
  applyHome();
  state.current = normalizeScreens(await api("/api/flows/" + id));
  renderEditor();
  renderFlowList();
}
// Ensure a flow has a `screens` array. Flows authored before screens existed
// (flat `steps`) are migrated: if their steps carry `screen` tags, regroup by
// consecutive tag; otherwise everything goes into a single "Screen 1".
function normalizeScreens(f) {
  if (Array.isArray(f.screens) && f.screens.length) {
    f.screens.forEach((sc) => { sc.steps = Array.isArray(sc.steps) ? sc.steps : []; });
    delete f.steps; // screens is the source of truth; server re-derives the flat list
    return f;
  }
  const steps = Array.isArray(f.steps) ? f.steps : [];
  delete f.steps;
  const screens = [];
  for (const s of steps) {
    const name = s.screen || "Screen 1";
    let sc = screens[screens.length - 1];
    if (!sc || sc.name !== name) { sc = { name, steps: [] }; screens.push(sc); }
    const { screen, ...rest } = s; // drop the redundant per-step tag
    sc.steps.push(rest);
  }
  if (!screens.length) screens.push({ name: "Screen 1", steps: [] });
  f.screens = screens;
  return f;
}

// The landing page: shown in the editor pane until a flow is picked. The cards
// mirror the side-nav tabs so the first click is never a guess.
const WELCOME_HTML = `
  <div class="welcome">
    <h1>Welcome to <span>NTR Automation</span></h1>
    <p class="welcome-lede">
      Build, run and review automated tests against your AppCard terminals.
      Please choose one of the items on the left to start your work — or jump straight in:
    </p>
    <div class="welcome-cards">
      <button class="welcome-card" data-goto="flows"><b>Flows</b><span>Author and organise test flows</span></button>
      <button class="welcome-card" data-goto="screens"><b>Screens</b><span>Name the terminal screens flows match on</span></button>
      <button class="welcome-card" data-goto="run"><b>Run</b><span>Run flows on a connected terminal</span></button>
      <button class="welcome-card" data-goto="logs"><b>Logs</b><span>Watch the terminal&#39;s live log stream</span></button>
      <button class="welcome-card" data-goto="history"><b>History</b><span>Past runs, screenshots and A/B reports</span></button>
      <button class="welcome-card" data-goto="settings"><b>Settings</b><span>Server, devices and retention</span></button>
    </div>
  </div>`;
function wireWelcome(wrap) {
  wrap.querySelectorAll("[data-goto]").forEach((b) => (b.onclick = () => switchView(b.dataset.goto)));
}

function renderEditor() {
  const f = state.current;
  const wrap = $("#flowEditor");
  if (!f) {
    // Welcome text belongs to the landing page only; inside Flows an empty editor
    // just prompts for a pick.
    if (state.home) { wrap.innerHTML = WELCOME_HTML; wireWelcome(wrap); }
    else wrap.innerHTML = `<div class="welcome"><p class="welcome-lede">Please choose a flow from the list on the left, or create a new one.</p></div>`;
    return;
  }
  wrap.innerHTML = "";

  const head = el("div", "editor-head");
  head.appendChild(el("h2", null, f.id ? "Edit flow" : "New flow"));
  const actions = el("div", "editor-actions");
  const jsonBtn = el("button", "btn small", "JSON");
  jsonBtn.onclick = toggleJson;
  const saveBtn = el("button", "btn primary", "Save");
  saveBtn.onclick = saveCurrent;
  actions.append(jsonBtn, saveBtn);
  if (f.id) {
    const dup = el("button", "btn small", "Clone");
    dup.type = "button";
    dup.title = "\u05e9\u05db\u05e4\u05d5\u05dc \u05d4\u05d1\u05d3\u05d9\u05e7\u05d4 \u05d1\u05d0\u05d5\u05ea\u05d4 \u05ea\u05d9\u05e7\u05d9\u05d9\u05d4";
    dup.onclick = () => openDupModal(f.id);
    const del = el("button", "btn small danger", "Delete");
    del.onclick = deleteCurrent;
    actions.append(dup, del);
  }
  head.appendChild(actions);
  wrap.appendChild(head);

  const bannerHost = el("div", "validation-host");
  wrap.appendChild(bannerHost);
  checkFlow(f).then((r) => {
    if (!state.current || state.current !== f) return;
    bannerHost.replaceChildren();
    if (!r.ok) bannerHost.appendChild(validationBanner(r.errors, { tone: "warn" }));
  }).catch(() => {});

  // The flow's name is the only thing worth filling in up here; the final-screen
  // assertion lives on the last step's "Then assert screen" instead.
  const nameField = field("Name", inputFor("name", f.name));
  nameField.className = "field flow-name-field";
  wrap.appendChild(nameField);
  appendDiffNote(wrap, f);
  wrap.appendChild(flowVarsSection(f));

  // Screens — each is a named group of steps.
  normalizeScreens(f);
  const screens = el("div", "screens-layer");
  const sh = el("div", "steps-head");
  sh.appendChild(el("span", null, "Screens"));
  const shActions = el("div", "editor-actions");
  const inspBtn = el("button", "btn small", "Inspect screen");
  inspBtn.onclick = () => openInspector();
  const addScreenBtn = el("button", "btn small primary", "+ Add screen");
  addScreenBtn.onclick = addScreen;
  shActions.append(inspBtn, addScreenBtn);
  sh.appendChild(shActions);
  screens.appendChild(sh);

  f.screens.forEach((sc, si) => screens.appendChild(screenGroup(sc, si)));
  wrap.appendChild(screens);
}

// One screen: an editable name header plus its steps and its own "add step".
function screenGroup(screen, si) {
  const box = el("div", "screen-group");
  const head = el("div", "screen-group-head");

  const nameInp = el("input", "screen-group-name");
  nameInp.value = screen.name || "";
  nameInp.placeholder = "Screen name (e.g. Keypad)";
  nameInp.oninput = () => { screen.name = nameInp.value; };
  head.appendChild(nameInp);

  const ctrls = el("div", "screen-group-ctrls");
  const up = el("button", "icon-btn", "&#x2191;"); up.title = "Move screen up"; up.onclick = () => moveScreen(si, -1);
  const down = el("button", "icon-btn", "&#x2193;"); down.title = "Move screen down"; down.onclick = () => moveScreen(si, 1);
  const insp = el("button", "btn small", "Inspect screen"); insp.title = "Capture steps into this screen"; insp.onclick = () => openInspector(si);
  const addStep = el("button", "btn small", "+ Add step"); addStep.onclick = () => openStepModal(si, null);
  const del = el("button", "icon-btn", "&times;"); del.title = "Delete screen"; del.onclick = () => deleteScreen(si);
  ctrls.append(up, down, insp, addStep, del);
  head.appendChild(ctrls);
  box.appendChild(head);
  box.appendChild(screenOptions(screen));

  const steps = el("div", "steps");
  screen.steps.forEach((s, i) => steps.appendChild(stepRow(s, si, i)));
  if (!screen.steps.length) steps.appendChild(el("div", "log-line", "&nbsp;&nbsp;No steps yet — add one or inspect the screen."));
  box.appendChild(steps);
  return box;
}
// The timing knobs matter on a handful of screens and confuse every other one,
// so they fold away behind a line that says what they're currently set to.
function screenOptions(screen) {
  const d = el("details", "screen-opts");
  const sum = el("summary");
  sum.textContent = screenOptionsSummary(screen);
  d.append(sum, screenWaitRow(screen), screenOptionalRow(screen));
  // Keep the closed-state line honest as the knobs inside change.
  d.addEventListener("change", () => { sum.textContent = screenOptionsSummary(screen); });
  return d;
}
function screenOptionsSummary(screen) {
  const w = screen.wait || {};
  const bits = [w.type === "none" ? "starts straight away"
    : w.type === "fixed" ? `waits ${(w.ms ?? 6000) / 1000} sec first`
    : w.screenId ? `waits for "${screenName(w.screenId)}"` : "waits for the screen to load"];
  if (screen.optional) bits.push("skipped when the screen isn't shown");
  return `Timing — ${bits.join(", ")}`;
}
// "Before this screen" wait config. Default (no config) waits for the next
// screen to load before acting on it; you can pin it to a specific screen
// definition for a precise check, use a fixed pause, or opt out with "No wait".
function screenWaitRow(screen) {
  const row = el("div", "screen-group-wait");
  row.appendChild(el("span", "wait-lbl", "Before this screen:"));

  const sel = el("select", "wait-type");
  for (const [v, label] of [["screen", "Wait until screen loads (default)"], ["fixed", "Wait fixed time"], ["none", "No wait"]]) {
    const o = el("option", null, label); o.value = v; sel.appendChild(o);
  }
  // Undefined wait === the default "wait until screen loads".
  sel.value = (screen.wait && screen.wait.type) || "screen";
  const extra = el("span", "wait-extra");

  const rebuild = () => {
    extra.innerHTML = "";
    if (sel.value === "screen") {
      // Optional: pin to a specific screen definition. Blank = just wait for the
      // UI to settle (works even for screens with no identifying elements).
      const scrSel = screenSelect(screen.wait && screen.wait.screenId, (v) => {
        screen.wait = { ...screen.wait, type: "screen", screenId: v || undefined };
        rebuild();
      });
      // Relabel the blank option so its meaning here is clear.
      const blank = scrSel.querySelector('option[value=""]');
      if (blank) blank.textContent = "(any — just wait for it to load)";
      extra.appendChild(scrSel);
      extra.appendChild(el("span", "wait-lbl", "timeout"));
      const to = el("input", "wait-secs"); to.type = "number"; to.min = "0"; to.step = "0.5";
      to.title = "How long to wait for the screen before giving up";
      to.value = (screen.wait && screen.wait.timeout != null ? screen.wait.timeout : 8000) / 1000;
      to.oninput = () => { screen.wait = { ...screen.wait, type: "screen", timeout: Math.max(0, Number(to.value) || 0) * 1000 }; };
      extra.append(to, el("span", "wait-unit", "seconds"));
      const chosen = state.screens.find((s) => s.id === (screen.wait && screen.wait.screenId));
      if (chosen && !(chosen.match && chosen.match.length))
        extra.appendChild(el("div", "wait-warn", `ⓘ "${chosen.name}" has no identifying elements — it'll wait for the screen to load/settle rather than check precisely. Add elements in the Screens tab for a precise check.`));
    } else if (sel.value === "fixed") {
      const secs = el("input", "wait-secs"); secs.type = "number"; secs.min = "0"; secs.step = "0.5";
      secs.value = (screen.wait && screen.wait.ms != null ? screen.wait.ms : 6000) / 1000;
      secs.oninput = () => { screen.wait = { type: "fixed", ms: Math.max(0, Number(secs.value) || 0) * 1000 }; };
      extra.append(secs, el("span", "wait-unit", "seconds"));
    }
  };
  sel.onchange = () => {
    if (sel.value === "none") screen.wait = { type: "none" };
    else if (sel.value === "fixed") screen.wait = { type: "fixed", ms: (screen.wait && screen.wait.ms) || 6000 };
    else screen.wait = { type: "screen", screenId: screen.wait && screen.wait.screenId, timeout: screen.wait && screen.wait.timeout };
    rebuild();
  };
  row.append(sel, extra);
  rebuild();
  return row;
}
// "Only sometimes shown" toggle. The terminal's feature flags decide whether some
// screens appear at all (enrollment's Birthday is one), so a flow that always
// expects them fails on a terminal that skips them. Marked optional, the engine
// checks whether the screen is up and skips its steps when it isn't.
function screenOptionalRow(screen) {
  const row = el("div", "screen-group-wait");
  const lbl = el("label", "wait-lbl");
  const box = el("input"); box.type = "checkbox"; box.checked = !!screen.optional;
  lbl.append(box, document.createTextNode(" Only sometimes shown — skip this screen if it isn't up"));
  row.appendChild(lbl);
  const extra = el("span", "wait-extra");
  const rebuild = () => {
    extra.innerHTML = "";
    if (!screen.optional) return;
    const first = (screen.steps || []).find((s) => s && s.value);
    const guard = screen.presentWhen && screen.presentWhen.value ? screen.presentWhen : first ? { by: first.by || (first.type === "tapId" ? "id" : "text"), value: first.value } : null;
    extra.appendChild(
      el("div", "wait-warn", guard
        ? `ⓘ Checked by ${guard.by}="${guard.value}" — the screen's own first target. Absent ⇒ the screen's steps are skipped.`
        : "ⓘ Nothing here identifies this screen, so its steps will run regardless. Add a step that targets an element (tap by text/resource-id).")
    );
    extra.appendChild(el("span", "wait-lbl", "give up after"));
    const to = el("input", "wait-secs"); to.type = "number"; to.min = "0"; to.step = "0.5";
    to.title = "How long to wait for the screen before treating it as not shown";
    to.value = (screen.optionalTimeout != null ? screen.optionalTimeout : 3000) / 1000;
    to.oninput = () => { screen.optionalTimeout = Math.max(0, Number(to.value) || 0) * 1000; };
    extra.append(to, el("span", "wait-unit", "seconds"));
  };
  box.onchange = () => {
    if (box.checked) screen.optional = true;
    else { delete screen.optional; delete screen.optionalTimeout; }
    rebuild();
  };
  row.appendChild(extra);
  rebuild();
  return row;
}
function addScreen() {
  const f = state.current;
  normalizeScreens(f);
  f.screens.push({ name: `Screen ${f.screens.length + 1}`, steps: [] });
  renderEditor();
}
function deleteScreen(si) {
  const f = state.current;
  const sc = f.screens[si];
  if (sc && sc.steps.length && !confirm(`Delete screen "${sc.name || si + 1}" and its ${sc.steps.length} step(s)?`)) return;
  f.screens.splice(si, 1);
  if (!f.screens.length) f.screens.push({ name: "Screen 1", steps: [] });
  renderEditor();
}
function moveScreen(si, dir) {
  const s = state.current.screens;
  const j = si + dir;
  if (j < 0 || j >= s.length) return;
  [s[si], s[j]] = [s[j], s[si]];
  renderEditor();
}

function field(label, input) {
  const d = el("div", "field");
  d.appendChild(el("label", null, label));
  d.appendChild(input);
  return d;
}
function inputFor(key, val, ph) {
  const i = el("input");
  i.value = val ?? ""; if (ph) i.placeholder = ph;
  i.oninput = () => {
    if (key === "tags") state.current.tags = i.value.split(",").map((s) => s.trim()).filter(Boolean);
    else state.current[key] = i.value;
  };
  return i;
}
function stepRow(s, si, i) {
  const row = el("div", "step-row");
  row.appendChild(el("span", "step-num", String(i + 1)));
  row.appendChild(el("span", "step-desc", stepSentence(s)));
  if (s.label) row.appendChild(el("span", "step-label", s.label));
  if (s.expectScreen) row.appendChild(el("span", "step-expect", `⇒ ${screenName(s.expectScreen)}`));
  const c = el("div", "step-ctrls");
  const up = el("button", "icon-btn", "&#x2191;"); up.onclick = () => moveStep(si, i, -1);
  const down = el("button", "icon-btn", "&#x2193;"); down.onclick = () => moveStep(si, i, 1);
  const edit = el("button", "icon-btn", "&#9998;"); edit.onclick = () => openStepModal(si, i);
  const del = el("button", "icon-btn", "&times;"); del.onclick = () => { state.current.screens[si].steps.splice(i, 1); renderEditor(); };
  c.append(up, down, edit, del);
  row.appendChild(c);
  return row;
}
// Move a step within its screen; at a screen boundary, hop to the adjacent screen.
function moveStep(si, i, dir) {
  const screens = state.current.screens;
  const steps = screens[si].steps;
  const j = i + dir;
  if (j >= 0 && j < steps.length) {
    [steps[i], steps[j]] = [steps[j], steps[i]];
  } else {
    const ti = si + dir;
    if (ti < 0 || ti >= screens.length) return; // top/bottom of the whole flow
    const [moved] = steps.splice(i, 1);
    if (dir < 0) screens[ti].steps.push(moved); // to end of previous screen
    else screens[ti].steps.unshift(moved);      // to start of next screen
  }
  renderEditor();
}
async function saveCurrent() {
  try {
    const f = state.current;
    const saved = f.id
      ? await api("/api/flows/" + f.id, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(f) })
      : await api("/api/flows", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(f) });
    state.current = saved;
    await loadFlows();
    renderEditor();
    toast("Saved");
  } catch (e) {
    toast(e.message, true);
    const host = $("#flowEditor")?.querySelector(".validation-host");
    if (host) {
      host.replaceChildren();
      if (e.details?.length) host.appendChild(validationBanner(e.details, { tone: "err" }));
      else host.appendChild(validationBanner([e.message], { tone: "err" }));
    }
  }
}
async function deleteCurrent() {
  if (!state.current.id) return;
  if (!confirm("Delete this flow?")) return;
  await api("/api/flows/" + state.current.id, { method: "DELETE" });
  state.current = null;
  await loadFlows();
  renderEditor();
}
function toggleJson() {
  const wrap = $("#flowEditor");
  const existing = wrap.querySelector(".json-area");
  if (existing) { renderEditor(); return; }
  const ta = el("textarea", "json-area");
  ta.value = JSON.stringify(state.current, null, 2);
  ta.onchange = () => { try { state.current = JSON.parse(ta.value); } catch (e) { toast("Invalid JSON", true); } };
  wrap.appendChild(ta);
}

// ---------- Step modal ----------
function openStepModal(screenIndex, index) {
  state.editingScreenIndex = screenIndex;
  state.editingStepIndex = index;
  const modal = $("#stepModal");
  const typeSel = $("#stepType");
  typeSel.innerHTML = "";
  const grouped = new Set(STEP_GROUPS.flatMap(([, keys]) => keys));
  const leftovers = Object.keys(STEP_TYPES).filter((k) => !grouped.has(k));
  for (const [name, keys] of [...STEP_GROUPS, ...(leftovers.length ? [["Other", leftovers]] : [])]) {
    const g = el("optgroup"); g.label = name;
    for (const k of keys) {
      if (!STEP_TYPES[k]) continue;
      const o = el("option", null, STEP_TYPES[k].label); o.value = k; g.appendChild(o);
    }
    typeSel.appendChild(g);
  }
  const existing = index != null ? state.current.screens[screenIndex].steps[index] : null;
  typeSel.value = existing ? existing.type : "tapText";
  $("#stepModalTitle").textContent = index != null ? "Edit step" : "Add step";
  const renderFields = () => renderStepFields(typeSel.value, existing && existing.type === typeSel.value ? existing : {});
  typeSel.onchange = renderFields;
  renderFields();
  // Populate the "then assert screen" dropdown (grouped by section).
  fillScreenOptions($("#stepExpectScreen"), existing && existing.expectScreen ? existing.expectScreen : "");
  modal.classList.remove("hidden");
}
const FIELD_LABELS = {
  value: "What to look for", exact: "Match the whole text exactly", by: "Find it by",
  pattern: "Expected pattern", max: "Give up after (tries)", wait: "Pause between tries (ms)",
  whileId: "Only while this element is on screen", ms: "How long (ms)", timeout: "Give up after (ms)",
  appId: "App package", key: "Key to press", name: "Label", duration: "Duration (ms)",
  x: "X", y: "Y", x1: "From X", y1: "From Y", x2: "To X", y2: "To Y",
};
// "value" means something different in every step type, so it gets its own words.
const VALUE_LABELS = {
  tapText: "Text on the button", tapId: "Element id", tapDesc: "Button description",
  inputText: "Text to type", enterNumber: "Number to type (digits or {{phone}})",
  waitForText: "Text to wait for", waitForId: "Element id to wait for",
  assertMatches: "Element to read", abCapture: "Test name", scrollTo: "What to scroll to",
};
const BY_LABELS = { text: "Visible text", id: "Element id", desc: "Content description" };
const FIELD_HELP = {
  exact: "Off: the text only has to appear somewhere in the element. On: it must match the whole text, character for character.",
  by: "How to recognise the element: the text you can read on screen, its internal id, or its accessibility description.",
  pattern: "A regular expression the text has to match. The example in the box matches three digits, a dash, then three digits.",
  max: "Stop after this many tries, so a stuck screen can't loop forever.",
  wait: "How long to pause between tries, in milliseconds (1000 = 1 second).",
  whileId: "Optional safety catch: keep tapping only while this element is still on screen.",
  ms: "How long to pause, in milliseconds (1000 = 1 second).",
  timeout: "How long to keep looking before the step gives up and fails, in milliseconds.",
  appId: "The Android package name. Leave it blank to use the app the flow is set to.",
  key: "A hardware key on the terminal — Back usually closes the current screen.",
  name: "A label for this screenshot so you can spot it in the run history.",
  duration: "How long the swipe takes, in milliseconds. Longer means a slower drag.",
  x: "Distance from the left edge of the screen, in pixels.",
  y: "Distance from the top of the screen, in pixels.",
  x1: "Where the finger starts — distance from the left edge, in pixels.",
  y1: "Where the finger starts — distance from the top, in pixels.",
  x2: "Where the finger ends — distance from the left edge, in pixels.",
  y2: "Where the finger ends — distance from the top, in pixels.",
  value: "What this step looks for on screen.",
};
// "value" does a different job in every step type, so it gets its own tooltip too.
const VALUE_HELP = {
  tapText: "The words printed on the button, exactly as they appear on the terminal.",
  tapId: "The element's internal id — copy it from Inspect screen, e.g. btn_continue.",
  tapDesc: "The element's accessibility description — copy it from Inspect screen.",
  tapIfPresent: "What to tap if it happens to be there. If it isn't, the flow just carries on.",
  tapWhilePresent: "What to tap over and over until it disappears — e.g. a Clip button on a list of coupons.",
  assertMatches: "Which element's text to read. By default that's an element id; change \"Find it by\" to use visible text.",
  scrollTo: "What to keep swiping up towards until it comes into view.",
  inputText: "The text to type into the field that's focused. Write {{name}} to drop in a dynamic value.",
  enterNumber: "The digits to press on the terminal's keypad. Write {{phone}} to take a number from a pool.",
  waitForText: "The text to wait for before the flow carries on.",
  waitForId: "The element id to wait for before the flow carries on.",
  assertVisible: "What has to be on screen. If it isn't, the test fails here.",
  assertNotVisible: "What must NOT be on screen. If it is there, the test fails here.",
  abCapture: "The name of the A/B test this capture belongs to — captures with the same name are compared.",
};
function fieldHelp(type, k) {
  return (k === "value" && VALUE_HELP[type]) || FIELD_HELP[k] || "";
}
function fieldLabel(type, k) {
  return (k === "value" && VALUE_LABELS[type]) || FIELD_LABELS[k] || k;
}
function renderStepFields(type, values) {
  const box = $("#stepFields");
  box.innerHTML = "";
  for (const f of STEP_TYPES[type].fields) {
    const label = el("label", null, fieldLabel(type, f.k) + (f.req ? " *" : ""));
    const help = fieldHelp(type, f.k);
    if (help) label.title = help;
    box.appendChild(label);
    let input;
    if (f.t === "check") {
      input = el("input"); input.type = "checkbox"; input.checked = !!values[f.k];
      input.style.width = "auto"; label.style.display = "inline-block"; label.style.marginRight = "8px";
    } else if (f.t === "select") {
      input = el("select");
      for (const o of f.opts) { const op = el("option", null, BY_LABELS[o] || o); op.value = o; input.appendChild(op); }
      input.value = values[f.k] ?? f.opts[0];
    } else {
      input = el("input"); input.type = f.t === "num" ? "number" : "text";
      input.value = values[f.k] ?? ""; if (f.ph) input.placeholder = f.ph;
    }
    if (help) input.title = help;
    input.dataset.key = f.k; input.dataset.ftype = f.t;
    box.appendChild(input);
  }
}
function collectStep() {
  const type = $("#stepType").value;
  const step = { type };
  for (const input of $("#stepFields").querySelectorAll("[data-key]")) {
    const k = input.dataset.key, t = input.dataset.ftype;
    if (t === "check") { if (input.checked) step[k] = true; }
    else if (t === "num") { if (input.value !== "") step[k] = Number(input.value); }
    else { if (input.value !== "") step[k] = input.value; }
  }
  const exp = $("#stepExpectScreen").value;
  if (exp) step.expectScreen = exp;
  return step;
}
function saveStep() {
  const step = collectStep();
  const steps = state.current.screens[state.editingScreenIndex].steps;
  if (state.editingStepIndex != null) {
    const prev = steps[state.editingStepIndex];
    // The description isn't an editable form field here — carry it across edits.
    if (prev && prev.label && step.label == null) step.label = prev.label;
    steps[state.editingStepIndex] = step;
  } else {
    steps.push(step);
  }
  $("#stepModal").classList.add("hidden");
  renderEditor();
}

// ---------- Inspector ----------
// Captured actions land in the screen the inspector was opened for
// (state.inspectScreenIndex), defaulting to the last screen.
function inspectTargetScreen() {
  const f = state.current;
  normalizeScreens(f);
  if (!f.screens.length) f.screens.push({ name: "Screen 1", steps: [] });
  let idx = state.inspectScreenIndex;
  if (typeof idx !== "number" || idx < 0 || idx >= f.screens.length) idx = f.screens.length - 1;
  return f.screens[idx];
}
// Remove a step object (by reference) from whichever screen holds it.
function removeStepRef(step) {
  for (const sc of state.current.screens || []) {
    const idx = sc.steps.indexOf(step);
    if (idx >= 0) { sc.steps.splice(idx, 1); return; }
  }
}
async function openInspector(screenIndex) {
  if (!state.current) return toast("Open or create a flow first", true);
  if (!state.activeSerial) return toast("No device selected", true);
  normalizeScreens(state.current);
  // Resolve which screen captured steps go into (default: last screen). The
  // top-level button passes no index; per-screen buttons pass their own.
  const n = state.current.screens.length;
  state.inspectScreenIndex =
    typeof screenIndex === "number" && screenIndex >= 0 && screenIndex < n ? screenIndex : n - 1;
  const target = state.current.screens[state.inspectScreenIndex];
  const head = $("#inspectModal .modal-head span");
  if (head) head.textContent = `Build screen: ${target?.name || "Screen"}`;
  state.inspectAdded = []; // steps captured during this inspector session
  $("#inspectModal").classList.remove("hidden");
  $("#elementOverlay").innerHTML = "";
  await loadScreens(); // so the per-step "expect screen" dropdowns are populated
  renderInspectList();
  await refreshShot();
  await loadElements();
}
// Re-screenshot the device and wait for the image to actually load, so element
// overlays (which scale against the image's natural size) line up correctly.
async function refreshShot() {
  if (!state.activeSerial) return;
  const img = $("#screenImg");
  await new Promise((resolve) => {
    img.onload = resolve;
    img.onerror = resolve;
    img.src = "/api/screen?serial=" + encodeURIComponent(state.activeSerial) + "&t=" + Date.now();
  });
  $("#elementOverlay").innerHTML = "";
}
// Wait until the image has a real on-screen size. The first time the inspector
// opens, loadElements can run before the browser has laid the freshly-loaded
// image out, so clientWidth/Height are still 0 — which makes scale 0, every
// overlay box zero-sized (un-clickable), and the first tap falls through to the
// image and is wrongly captured as a raw coordinate instead of the element.
function whenImageSized(img) {
  return new Promise((resolve) => {
    let tries = 0;
    const check = () => {
      if ((img.clientWidth && img.clientHeight) || tries++ > 30) return resolve();
      requestAnimationFrame(check);
    };
    check();
  });
}
async function loadElements() {
  if (!state.activeSerial) return;
  try {
    const nodes = await api("/api/elements?serial=" + encodeURIComponent(state.activeSerial));
    const img = $("#screenImg");
    await whenImageSized(img);
    if (!img.naturalWidth || !img.clientWidth) return; // nothing sensible to scale against yet
    const scaleX = img.clientWidth / img.naturalWidth;
    const scaleY = img.clientHeight / img.naturalHeight;
    const ov = $("#elementOverlay");
    ov.innerHTML = "";
    ov.style.width = img.clientWidth + "px";
    ov.style.height = img.clientHeight + "px";
    for (const n of nodes) {
      const b = n.bounds;
      const box = el("div", "el");
      box.style.left = b.x1 * scaleX + "px";
      box.style.top = b.y1 * scaleY + "px";
      box.style.width = (b.x2 - b.x1) * scaleX + "px";
      box.style.height = (b.y2 - b.y1) * scaleY + "px";
      box.title = n.text || n.resourceId || n.contentDesc || n.className;
      box.onclick = (ev) => { ev.stopPropagation(); box.classList.add("added"); captureAction(stepFromElement(n), n.center); };
      ov.appendChild(box);
    }
  } catch (e) { toast(e.message, true); }
}
function stepFromElement(n) {
  if (n.text) return { type: "tapText", value: n.text };
  if (n.resourceId) return { type: "tapId", value: n.resourceId };
  if (n.contentDesc) return { type: "tapDesc", value: n.contentDesc };
  return { type: "tap", x: n.center.x, y: n.center.y };
}
function screenClick(ev) {
  const img = $("#screenImg");
  const rect = img.getBoundingClientRect();
  const x = Math.round(((ev.clientX - rect.left) / img.clientWidth) * img.naturalWidth);
  const y = Math.round(((ev.clientY - rect.top) / img.clientHeight) * img.naturalHeight);
  captureAction({ type: "tap", x, y }, { x, y });
}
// Capture a step: add it to the live flow and to this session's list, then focus
// its description field so the user can label the action they just performed.
// `point` is the device coordinate to forward when live-tap mode is on.
function captureAction(step, point) {
  inspectTargetScreen().steps.push(step);
  state.inspectAdded.push(step);
  state._focusLastDesc = true;
  renderInspectList();
  renderEditor();
  if (point && $("#liveTap").checked) liveTap(point);
}
// Live-tap mode: actually tap the device where the user clicked, then refresh the
// screenshot + element overlay so they can keep building against the new screen.
async function liveTap(point) {
  try {
    await api("/api/tap", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serial: state.activeSerial, x: point.x, y: point.y }) });
    await new Promise((r) => setTimeout(r, 700)); // let the screen settle/animate
    await refreshShot();
    await loadElements();
  } catch (e) { toast(e.message, true); }
}
function renderInspectList() {
  const box = $("#inspectList");
  box.innerHTML = "";
  if (!state.inspectAdded.length) {
    box.appendChild(el("div", "inspect-empty", "No actions captured yet. Click an element on the screen."));
    return;
  }
  state.inspectAdded.forEach((step, i) => {
    const row = el("div", "inspect-item");
    row.appendChild(el("span", "inspect-item-num", String(i + 1)));
    const main = el("div", "inspect-item-main");
    main.appendChild(el("div", "inspect-item-sum", stepSentence(step)));
    const desc = el("input", "inspect-item-desc");
    desc.type = "text";
    desc.placeholder = "Describe this action (e.g. pressed button 1)";
    desc.value = step.label || "";
    desc.oninput = () => { step.label = desc.value || undefined; };
    main.appendChild(desc);
    // Per-step assertion: after this action, expect a screen.
    const assertRow = el("div", "inspect-item-assert");
    assertRow.appendChild(el("span", "assert-lbl", "then expect screen:"));
    assertRow.appendChild(screenSelect(step.expectScreen, (v) => { step.expectScreen = v || undefined; }));
    main.appendChild(assertRow);
    row.appendChild(main);
    const del = el("button", "icon-btn", "&times;");
    del.onclick = () => {
      removeStepRef(step);
      state.inspectAdded.splice(i, 1);
      renderInspectList();
      renderEditor();
    };
    row.appendChild(del);
    box.appendChild(row);
  });
  if (state._focusLastDesc) {
    state._focusLastDesc = false;
    const last = box.querySelector(".inspect-item:last-child .inspect-item-desc");
    if (last) last.focus();
  }
}
async function inspectSave() {
  await saveCurrent();
  $("#inspectModal").classList.add("hidden");
}

// ---------- Screens (reusable assertion targets) ----------
async function loadScreens() {
  try { state.screens = await api("/api/screens"); }
  catch { state.screens = []; }
  refreshScreenValidations();
}
// Full-size image viewer (lightbox). Click anywhere / Esc to close.
function openLightbox(src) {
  $("#lightboxImg").src = src;
  $("#lightbox").classList.remove("hidden");
}
function closeLightbox() {
  $("#lightbox").classList.add("hidden");
  $("#lightboxImg").src = "";
}

// ---------- Number pools & flow variables ----------
async function loadPools() {
  try { state.pools = await api("/api/number-pools"); }
  catch { state.pools = []; }
}
function poolSelect(selectedId, onChange) {
  const sel = el("select");
  const none = el("option", null, "(choose pool)"); none.value = ""; sel.appendChild(none);
  for (const p of state.pools) { const o = el("option", null, `${p.name} (${p.start}–${p.end})`); o.value = p.id; sel.appendChild(o); }
  sel.value = selectedId || "";
  sel.onchange = () => onChange(sel.value);
  return sel;
}
// The flow editor's "Dynamic values" block: bind variable names to number pools.
function flowVarsSection(f) {
  const box = el("div", "flow-vars");
  const head = el("div", "steps-head");
  head.appendChild(el("span", null, "Dynamic values (unique per run)"));
  const acts = el("div", "editor-actions");
  const addBtn = el("button", "btn small", "+ Variable");
  addBtn.onclick = () => { (f.variables ||= []).push({ name: "phone", pool: "" }); renderEditor(); };
  const mgBtn = el("button", "btn small", "Manage pools…");
  mgBtn.onclick = openPoolsModal;
  acts.append(addBtn, mgBtn);
  head.appendChild(acts);
  box.appendChild(head);
  const vars = f.variables || [];
  if (!vars.length) box.appendChild(el("div", "hint", "None. Add a variable to inject a unique value — reference it in a step as {{name}} (e.g. an Enter number step with value {{phone}})."));
  vars.forEach((v, i) => {
    const row = el("div", "var-row");
    const nameInp = el("input", "var-name"); nameInp.value = v.name || ""; nameInp.placeholder = "name (e.g. phone)";
    nameInp.oninput = () => { v.name = nameInp.value; };
    row.appendChild(nameInp);
    row.appendChild(poolSelect(v.pool, (val) => { v.pool = val; }));
    const del = el("button", "icon-btn", "&times;"); del.onclick = () => { vars.splice(i, 1); renderEditor(); };
    row.appendChild(del);
    box.appendChild(row);
  });
  return box;
}
function openPoolsModal() {
  $("#poolsModal").classList.remove("hidden");
  loadPools().then(() => { renderPoolsList(); resetPoolForm(); });
}
function resetPoolForm() {
  state.editingPoolId = null;
  $("#poolFormTitle").textContent = "New pool";
  $("#poolSave").textContent = "Create pool";
  $("#poolName").value = ""; $("#poolStart").value = ""; $("#poolEnd").value = "";
}
function renderPoolsList() {
  const box = $("#poolsList");
  box.innerHTML = "";
  if (!state.pools.length) { box.appendChild(el("div", "inspect-empty", "No pools yet.")); return; }
  for (const p of state.pools) {
    const row = el("div", "pool-row");
    const info = el("div", "pool-info");
    info.appendChild(el("div", "pool-name", p.name));
    const padTo = Math.max(String(p.start).length, String(p.end).length);
    const nextVal = String(p.next).padStart(padTo, "0");
    info.appendChild(el("div", "pool-sum", `${p.start}–${p.end} · next: ${nextVal}`));
    row.appendChild(info);
    const edit = el("button", "icon-btn", "&#9998;"); edit.title = "Edit"; edit.onclick = () => editPool(p);
    const reset = el("button", "icon-btn", "&#8635;"); reset.title = "Reset cursor to start"; reset.onclick = () => resetPoolCursor(p);
    const del = el("button", "icon-btn", "&times;"); del.title = "Delete"; del.onclick = () => deletePool(p);
    row.append(edit, reset, del);
    box.appendChild(row);
  }
}
function editPool(p) {
  state.editingPoolId = p.id;
  $("#poolFormTitle").textContent = "Edit pool";
  $("#poolSave").textContent = "Save pool";
  $("#poolName").value = p.name; $("#poolStart").value = p.start; $("#poolEnd").value = p.end;
}
async function savePoolForm() {
  const body = { name: $("#poolName").value, start: $("#poolStart").value, end: $("#poolEnd").value };
  try {
    if (state.editingPoolId) await api("/api/number-pools/" + state.editingPoolId, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    else await api("/api/number-pools", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    await loadPools();
    renderPoolsList();
    resetPoolForm();
    renderEditor(); // refresh pool dropdowns in the open flow
    toast("Pool saved");
  } catch (e) { toast(e.message, true); }
}
async function resetPoolCursor(p) {
  if (!confirm(`Reset "${p.name}" back to ${p.start}? Runs will reuse numbers from the start.`)) return;
  try { await api("/api/number-pools/" + p.id + "/reset", { method: "POST" }); await loadPools(); renderPoolsList(); toast("Cursor reset"); }
  catch (e) { toast(e.message, true); }
}
async function deletePool(p) {
  if (!confirm(`Delete pool "${p.name}"?`)) return;
  try { await api("/api/number-pools/" + p.id, { method: "DELETE" }); await loadPools(); renderPoolsList(); renderEditor(); toast("Pool deleted"); }
  catch (e) { toast(e.message, true); }
}
async function loadSections() {
  try { state.screenSections = await api("/api/sections"); }
  catch { state.screenSections = []; }
}
function screenName(id) {
  const s = state.screens.find((x) => x.id === id);
  return s ? s.name : id;
}
function screenSummary(s) {
  const parts = (s.match || []).map((m) => `${m.by}:"${m.value}"`);
  const sum = parts.join(" + ") || "(no elements)";
  return s.version ? `NTR ${s.version} · ${sum}` : sum;
}
// Section names for the editor (registry ∪ any used by screens).
function screenSections() {
  const used = state.screens.map((s) => (s.section || "").trim()).filter(Boolean);
  return [...new Set([...(state.screenSections || []), ...used])];
}
// Order section headings by the registry order; Ungrouped last, unregistered
// (used-but-not-in-registry) between registered and Ungrouped.
function compareSections(a, b) {
  const key = (s) => {
    if (s === "Ungrouped") return [2, 0, ""];
    const i = (state.screenSections || []).indexOf(s);
    return i >= 0 ? [0, i, ""] : [1, 0, s.toLowerCase()];
  };
  const ka = key(a), kb = key(b);
  return ka[0] - kb[0] || ka[1] - kb[1] || String(ka[2]).localeCompare(String(kb[2]));
}
// Populate a <select> with screens grouped into <optgroup>s by section.
function fillScreenOptions(sel, selectedId) {
  sel.innerHTML = "";
  const none = el("option", null, "(none)"); none.value = ""; sel.appendChild(none);
  const groups = {};
  for (const s of state.screens) { const sec = (s.section || "").trim() || "Ungrouped"; (groups[sec] ||= []).push(s); }
  for (const sec of Object.keys(groups).sort(compareSections)) {
    const og = el("optgroup"); og.label = sec;
    for (const s of groups[sec]) { const o = el("option", null, s.name); o.value = s.id; og.appendChild(o); }
    sel.appendChild(og);
  }
  sel.value = selectedId || "";
}
// A screen <select> (grouped) used by step & flow editors.
function screenSelect(selectedId, onChange) {
  const sel = el("select");
  fillScreenOptions(sel, selectedId);
  sel.onchange = () => onChange(sel.value);
  return sel;
}

// Entered when the Screens tab is opened.
async function openScreens() {
  state.editingScreen = null;
  await Promise.all([loadScreens(), loadSections()]);
  renderSectionsList();
  renderScreensGallery();
  renderScreenEditor(null);
  // Now that the view has a layout, re-clamp the columns: widths restored while it
  // was hidden could be wider than this window allows.
  resizers.sections?.();
  resizers.screenEdit?.();
}
function renderSectionsList() {
  const ul = $("#sectionsList");
  ul.innerHTML = "";
  const addRow = (label, filterVal, count, sectionName) => {
    const li = el("li", "section-row" + (state.sectionFilter === filterVal ? " active" : ""));
    li.appendChild(el("span", "section-name", label));
    li.appendChild(el("span", "section-count", String(count)));
    if (sectionName != null) {
      const edit = el("button", "icon-btn", "&#9998;");
      edit.title = "Rename section";
      edit.onclick = (e) => { e.stopPropagation(); renameSectionPrompt(sectionName); };
      const del = el("button", "icon-btn", "&times;");
      del.title = "Delete section";
      del.onclick = (e) => { e.stopPropagation(); deleteSectionConfirm(sectionName); };
      li.append(edit, del);
      // Drag to reorder (only real sections are draggable).
      li.draggable = true;
      li.ondragstart = (e) => { e.dataTransfer.effectAllowed = "move"; state._dragSection = sectionName; };
      li.ondragend = () => { state._dragSection = null; document.querySelectorAll(".section-row.drag-over").forEach((r) => r.classList.remove("drag-over")); };
      li.ondragover = (e) => { if (state._dragSection && state._dragSection !== sectionName) { e.preventDefault(); li.classList.add("drag-over"); } };
      li.ondragleave = () => li.classList.remove("drag-over");
      li.ondrop = (e) => { e.preventDefault(); li.classList.remove("drag-over"); reorderSectionBefore(state._dragSection, sectionName); };
    }
    li.onclick = () => { state.sectionFilter = filterVal; renderSectionsList(); renderScreensGallery(); };
    ul.appendChild(li);
  };
  addRow("All screens", null, state.screens.length);
  for (const sec of state.screenSections) {
    addRow(sec, sec, state.screens.filter((s) => (s.section || "").trim() === sec).length, sec);
  }
  const ungrouped = state.screens.filter((s) => !(s.section || "").trim()).length;
  if (ungrouped) addRow("Ungrouped", "__ungrouped__", ungrouped);
}
async function addSectionPrompt() {
  const name = prompt("New section name:");
  if (!name || !name.trim()) return;
  try {
    await api("/api/sections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: name.trim() }) });
    await loadSections();
    renderSectionsList();
    toast("Section added");
  } catch (e) { toast(e.message, true); }
}
async function renameSectionPrompt(oldName) {
  const name = prompt("Rename section:", oldName);
  if (!name || !name.trim() || name.trim() === oldName) return;
  try {
    await api("/api/sections", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ oldName, newName: name.trim() }) });
    if (state.sectionFilter === oldName) state.sectionFilter = name.trim();
    await Promise.all([loadScreens(), loadSections()]);
    renderSectionsList();
    renderScreensGallery();
    toast("Section renamed");
  } catch (e) { toast(e.message, true); }
}
async function deleteSectionConfirm(name) {
  if (!confirm(`Delete section "${name}"? Screens in it become Ungrouped.`)) return;
  try {
    await api("/api/sections/" + encodeURIComponent(name), { method: "DELETE" });
    if (state.sectionFilter === name) state.sectionFilter = null;
    await Promise.all([loadScreens(), loadSections()]);
    renderSectionsList();
    renderScreensGallery();
    toast("Section deleted");
  } catch (e) { toast(e.message, true); }
}
// Move `dragged` to just before `target` in the section order and persist.
async function reorderSectionBefore(dragged, target) {
  if (!dragged || dragged === target) return;
  const order = [...state.screenSections];
  const from = order.indexOf(dragged);
  if (from < 0) return;
  order.splice(from, 1);
  const to = order.indexOf(target);
  order.splice(to < 0 ? order.length : to, 0, dragged);
  state.screenSections = order; // optimistic
  renderSectionsList();
  renderScreensGallery();
  try {
    await api("/api/sections/reorder", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ order }) });
  } catch (e) {
    toast(e.message, true);
    await loadSections();
    renderSectionsList();
  }
}
function renderScreensGallery() {
  const box = $("#screensGallery");
  box.innerHTML = "";
  const q = ($("#screenSearch").value || "").trim().toLowerCase();
  let screens = state.screens;
  if (state.sectionFilter === "__ungrouped__") screens = screens.filter((s) => !(s.section || "").trim());
  else if (state.sectionFilter) screens = screens.filter((s) => (s.section || "").trim() === state.sectionFilter);
  if (q) screens = screens.filter((s) => (s.name || "").toLowerCase().includes(q) || (s.section || "").toLowerCase().includes(q));
  if (!screens.length) { box.appendChild(el("div", "inspect-empty", "No screens here — click + New screen.")); return; }

  // Group by section; "Ungrouped" always sorts last.
  const groups = {};
  for (const s of screens) { const sec = (s.section || "").trim() || "Ungrouped"; (groups[sec] ||= []).push(s); }
  const names = Object.keys(groups).sort(compareSections);
  for (const sec of names) {
    box.appendChild(el("div", "screens-section-head", `${sec} · ${groups[sec].length}`));
    const grid = el("div", "screens-grid");
    for (const s of groups[sec]) grid.appendChild(screenCard(s));
    box.appendChild(grid);
  }
  markSelectedScreen();
}
function screenCard(s) {
  const card = el("div", "screen-item");
  card.dataset.id = s.id;
  const thumb = el("div", "screen-thumb-wrap");
  const langs = ["en", "es"].filter((l) => screenImageUrl(s, l));
  const base = screenImageUrl(s, "en") || screenImageUrl(s, "es");
  if (base) {
    const src = base + "?t=" + encodeURIComponent(s.updatedAt || "");
    const img = el("img", "screen-thumb");
    img.src = src;
    img.alt = s.name;
    img.onerror = () => { thumb.innerHTML = ""; thumb.appendChild(el("div", "screen-thumb-empty", "no picture")); };
    thumb.appendChild(img);
    const zoom = el("button", "thumb-zoom", "🔍");
    zoom.title = "View larger";
    zoom.onclick = (e) => { e.stopPropagation(); openLightbox(src); };
    thumb.appendChild(zoom);
    if (langs.length) thumb.appendChild(el("div", "thumb-langs", langs.map((l) => l.toUpperCase()).join(" ")));
  } else {
    thumb.appendChild(el("div", "screen-thumb-empty", "no picture"));
  }
  card.appendChild(thumb);
  card.appendChild(el("div", "screen-item-name", s.name));
  card.appendChild(el("div", "screen-item-sum", screenSummary(s)));
  const sv = state.validation?.screens?.[s.id];
    if (sv && sv.ok === false) {
      const b = el("span", "val-badge", "!");
      b.title = (sv.errors || []).join("\n");
      card.style.position = "relative";
      card.appendChild(b);
    }
    card.onclick = () => { state.editingScreen = JSON.parse(JSON.stringify(s)); renderScreenEditor(state.editingScreen); markSelectedScreen(); };
  return card;
}
function markSelectedScreen() {
  const id = state.editingScreen && state.editingScreen.id;
  document.querySelectorAll("#screensGallery .screen-item").forEach((r) => r.classList.toggle("active", r.dataset.id === id));
}
function newScreenEdit() {
  state.editingScreen = { name: "", section: "", match: [{ by: "id", value: "" }] };
  renderScreenEditor(state.editingScreen);
  markSelectedScreen();
}
function renderScreenEditor(screen) {
  const col = $("#screenEditCol");
  col.innerHTML = "";
  if (!screen) { col.appendChild(el("div", "empty-state", "Select a screen or create a new one.")); return; }

  const bannerHost = el("div", "validation-host");
  col.appendChild(bannerHost);
  checkScreen(screen).then((r) => {
    if (state.editingScreen !== screen) return;
    bannerHost.replaceChildren();
    if (!r.ok) bannerHost.appendChild(validationBanner(r.errors, { tone: "warn" }));
  }).catch(() => {});

  const nameField = el("div", "field");
  nameField.appendChild(el("label", null, "Screen name"));
  const nameInp = el("input"); nameInp.value = screen.name || ""; nameInp.placeholder = "e.g. Email entry";
  nameInp.oninput = () => { screen.name = nameInp.value; };
  nameField.appendChild(nameInp);
  col.appendChild(nameField);

  // Section — required. Choose an existing one or create a new one (no screen
  // is left in the uneditable "Ungrouped" bucket).
  const secField = el("div", "field");
  secField.appendChild(el("label", null, "Section *"));
  const secSel = el("select");
  const ph = el("option", null, "— choose a section —"); ph.value = ""; secSel.appendChild(ph);
  for (const sec of screenSections()) { const o = el("option", null, sec); o.value = sec; secSel.appendChild(o); }
  const createOpt = el("option", null, "➕ Create new section…"); createOpt.value = "__new__"; secSel.appendChild(createOpt);
  secSel.value = screen.section || "";
  secSel.onchange = async () => {
    if (secSel.value !== "__new__") { screen.section = secSel.value; return; }
    secSel.value = screen.section || "";
    const name = prompt("New section name:");
    if (!name || !name.trim()) return;
    try {
      await api("/api/sections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: name.trim() }) });
      await loadSections();
      renderSectionsList();
      screen.section = name.trim();
      renderScreenEditor(screen); // rebuild so the new section is selectable/selected
    } catch (e) { toast(e.message, true); }
  };
  secField.appendChild(secSel);
  col.appendChild(secField);

  col.appendChild(el("label", null, "Identifying elements (optional — needed only to assert this screen)"));
  const matchBox = el("div", "match-list");
  col.appendChild(matchBox);
  const renderMatch = () => {
    matchBox.innerHTML = "";
    screen.match.forEach((m, i) => {
      const row = el("div", "match-row");
      const bySel = el("select");
      for (const b of ["id", "text", "desc"]) { const o = el("option", null, b); o.value = b; bySel.appendChild(o); }
      bySel.value = m.by; bySel.onchange = () => { m.by = bySel.value; };
      const val = el("input"); val.value = m.value; val.placeholder = "value"; val.oninput = () => { m.value = val.value; };
      const del = el("button", "icon-btn", "&times;"); del.onclick = () => { screen.match.splice(i, 1); renderMatch(); };
      row.append(bySel, val, del);
      matchBox.appendChild(row);
    });
    if (!screen.match.length) matchBox.appendChild(el("div", "inspect-empty", "No elements — add one or capture from the device."));
  };
  renderMatch();

  const actions = el("div", "editor-actions");
  const addBtn = el("button", "btn small", "+ Add element");
  addBtn.onclick = () => { screen.match.push({ by: "id", value: "" }); renderMatch(); };
  const capBtn = el("button", "btn small", "Capture from device");
  capBtn.onclick = () => captureScreenElements(screen, renderMatch);
  actions.append(addBtn, capBtn);
  col.appendChild(actions);
  col.appendChild(el("div", "screen-capture-area"));

  // Which NTR build the pictures below were taken on — the screens drift between
  // releases, so a picture is only trustworthy next to its version.
  const verField = el("div", "field");
  const verLbl = el("label", null, "NTR version in these pictures");
  verLbl.title = "The terminal build these reference pictures were captured on, e.g. 14.2.1. Leave blank if you don't know.";
  verField.appendChild(verLbl);
  const verInp = el("input");
  verInp.value = screen.version || "";
  verInp.placeholder = "e.g. 14.2.1";
  verInp.title = verLbl.title;
  verInp.oninput = () => { screen.version = verInp.value; };
  verField.appendChild(verInp);
  col.appendChild(verField);

  // Reference picture — one per language, switched with the dropdown.
  const picHead = el("div", "img-lang-row");
  picHead.appendChild(el("label", null, "Reference picture"));
  const langSel = el("select", "img-lang-sel");
  for (const [code, label] of SCREEN_LANGS) { const o = el("option", null, label); o.value = code; langSel.appendChild(o); }
  langSel.value = state.screenLang || "en";
  langSel.onchange = () => { state.screenLang = langSel.value; renderImgSection(); };
  picHead.appendChild(langSel);
  col.appendChild(picHead);

  const imgSection = el("div");
  col.appendChild(imgSection);
  const renderImgSection = () => {
    imgSection.innerHTML = "";
    const lang = state.screenLang || "en";
    const base = screenImageUrl(screen, lang);
    const src = base ? base + "?t=" + encodeURIComponent(screen.updatedAt || "") : null;
    const wrap = el("div", "screen-image-preview");
    if (src) {
      const img = el("img");
      img.src = src;
      img.title = "Click to view larger";
      img.onclick = () => openLightbox(src);
      wrap.appendChild(img);
    } else {
      wrap.appendChild(el("div", "inspect-empty", `No ${lang.toUpperCase()} picture yet — capture one from the device.`));
    }
    imgSection.appendChild(wrap);
    const acts = el("div", "editor-actions");
    const shotBtn = el("button", "btn small", `📷 Capture ${lang.toUpperCase()}`);
    shotBtn.onclick = () => captureScreenshot(screen, lang);
    acts.appendChild(shotBtn);
    if (src) {
      const zoomBtn = el("button", "btn small", "🔍 View larger");
      zoomBtn.onclick = () => openLightbox(src);
      acts.appendChild(zoomBtn);
    }
    imgSection.appendChild(acts);
  };
  renderImgSection();

  const foot = el("div", "inspect-foot");
  const save = el("button", "btn primary", "Save screen"); save.onclick = () => saveScreen(screen);
  foot.appendChild(save);
  if (screen.id) { const del = el("button", "btn small danger", "Delete"); del.onclick = () => deleteScreenDef(screen); foot.appendChild(del); }
  col.appendChild(foot);
}
async function captureScreenElements(screen, rerender) {
  if (!state.activeSerial) return toast("No device selected", true);
  try {
    const nodes = await api("/api/elements?serial=" + encodeURIComponent(state.activeSerial));
    const area = $("#screenEditCol").querySelector(".screen-capture-area");
    area.innerHTML = "";
    area.appendChild(el("div", "hint", "Click an element on the current screen to use it as an identifier:"));
    const list = el("div", "capture-chips");
    for (const n of nodes) {
      const label = n.resourceId ? n.resourceId.split("/").pop() : (n.text || n.contentDesc || "");
      if (!label) continue;
      const chip = el("button", "chip", label);
      chip.title = n.resourceId || n.text || n.contentDesc || "";
      chip.onclick = () => {
        const by = n.resourceId ? "id" : n.text ? "text" : "desc";
        const value = n.resourceId || n.text || n.contentDesc;
        screen.match.push({ by, value });
        rerender();
      };
      list.appendChild(chip);
    }
    area.appendChild(list);
  } catch (e) { toast(e.message, true); }
}
async function saveScreen(screen) {
  if (!screen.name || !screen.name.trim()) { toast("Screen needs a name", true); return null; }
  const clean = { name: screen.name.trim(), match: (screen.match || []).filter((m) => m.value && m.value.trim()) };
  clean.section = (screen.section || "").trim();
  clean.version = (screen.version || "").trim();
  if (!clean.section) { toast("Choose or create a section for this screen", true); return null; }
  try {
    const saved = screen.id
      ? await api("/api/screens/" + screen.id, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(clean) })
      : await api("/api/screens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(clean) });
    await Promise.all([loadScreens(), loadSections()]);
    state.editingScreen = JSON.parse(JSON.stringify(saved));
    renderSectionsList();
    renderScreensGallery();
    renderScreenEditor(state.editingScreen);
    markSelectedScreen();
    toast("Screen saved");
    return state.editingScreen;
  } catch (e) {
    toast(e.message, true);
    const host = $("#screenEditCol")?.querySelector(".validation-host");
    if (host) {
      host.replaceChildren();
      if (e.details?.length) host.appendChild(validationBanner(e.details, { tone: "err" }));
      else host.appendChild(validationBanner([e.message], { tone: "err" }));
    }
    return null;
  }
}
// Capture the device's current screen as this screen's reference picture (per language).
async function captureScreenshot(screen, lang = "en") {
  if (!state.activeSerial) return toast("No device selected", true);
  if (!screen.id) {
    const saved = await saveScreen(screen); // needs an id to attach the image to
    if (!saved) return;
    screen = state.editingScreen;
  }
  try {
    const updated = await api("/api/screens/" + screen.id + "/image", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serial: state.activeSerial, lang }) });
    await loadScreens();
    state.editingScreen = JSON.parse(JSON.stringify(updated));
    renderScreensGallery();
    renderScreenEditor(state.editingScreen);
    markSelectedScreen();
    toast(`${lang.toUpperCase()} picture captured`);
  } catch (e) { toast(e.message, true); }
}
async function deleteScreenDef(screen) {
  if (!screen.id) return;
  if (!confirm(`Delete screen "${screen.name}"?`)) return;
  try {
    await api("/api/screens/" + screen.id, { method: "DELETE" });
    await loadScreens();
    state.editingScreen = null;
    renderScreensGallery();
    renderScreenEditor(null);
    toast("Screen deleted");
  } catch (e) { toast(e.message, true); }
}

// ---------- Run ----------
// All flow ids inside a folder, including its nested subfolders.
function subtreeFlowIds(folderId) {
  let ids = folderFlows(folderId).map((f) => f.id);
  for (const sub of childFolders(folderId)) ids = ids.concat(subtreeFlowIds(sub.id));
  return ids;
}
function renderRunFlowList() {
  const ul = $("#runFlowItems");
  ul.innerHTML = "";
  const q = (state.runFilter || "").trim().toLowerCase();
  if (q) {
    // Flat list of matching flows (selections persist even when filtered out).
    const matches = state.flows.filter((f) => flowMatches(f, q)).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    if (!matches.length) { ul.appendChild(el("li", "folder-empty", `No flows match “${state.runFilter.trim()}”.`)); return; }
    for (const flow of matches) ul.appendChild(runFlowItem(flow, 0));
    return;
  }
  const renderInto = (parentId, depth) => {
    for (const folder of childFolders(parentId)) {
      ul.appendChild(runFolderHeader(folder, depth));
      if (state.expandedFolders.has(folder.id)) renderInto(folder.id, depth + 1);
    }
    for (const flow of folderFlows(parentId)) ul.appendChild(runFlowItem(flow, depth));
  };
  renderInto(null, 0);
  if (!state.flows.length) ul.appendChild(el("li", "folder-empty", "No flows yet."));
}
function runFolderHeader(folder, depth) {
  const li = el("li", "run-folder");
  li.style.paddingLeft = 10 + depth * 14 + "px";
  const ids = subtreeFlowIds(folder.id);
  const selected = ids.filter((id) => state.runFlowSelection.has(id)).length;
  const cb = el("input"); cb.type = "checkbox";
  cb.checked = ids.length > 0 && selected === ids.length;
  cb.indeterminate = selected > 0 && selected < ids.length;
  cb.disabled = ids.length === 0;
  cb.onchange = () => {
    if (cb.checked) ids.forEach((id) => state.runFlowSelection.add(id));
    else ids.forEach((id) => state.runFlowSelection.delete(id));
    renderRunFlowList();
  };
  const expanded = state.expandedFolders.has(folder.id);
  const caret = el("span", "caret", expanded ? "▾" : "▸");
  const label = el("label", null, `📁 ${folder.name} <span style="color:var(--muted)">(${ids.length})</span>`);
  const toggle = (e) => { e.preventDefault(); toggleFolder(folder.id); };
  caret.onclick = toggle;
  label.onclick = toggle;
  li.append(cb, caret, label);
  return li;
}
function runFlowItem(flow, depth) {
  const li = el("li", "run-flow-item");
  li.style.paddingLeft = 10 + depth * 14 + "px";
  li.title = flow.name;
  const cb = el("input"); cb.type = "checkbox"; cb.checked = state.runFlowSelection.has(flow.id);
  cb.onchange = () => {
    cb.checked ? state.runFlowSelection.add(flow.id) : state.runFlowSelection.delete(flow.id);
    renderRunFlowList();
  };
  const label = el("label", null, `${flow.name} <span style="color:var(--muted)">(${flow.steps?.length || 0})</span>`);
  li.append(cb, label);
  const meta = el("div", "run-flow-time", timingLabel(flow.id));
  const dots = recentResults(flow.id);
  if (dots) meta.appendChild(dots);
  li.appendChild(meta);
  return li;
}
async function runSelected() {
  if (!state.activeSerial) return toast("No device selected", true);
  const flowIds = state.flows.filter((f) => state.runFlowSelection.has(f.id)).map((f) => f.id);
  if (!flowIds.length) return toast("Select at least one flow", true);
  const repeat = Math.min(Math.max(parseInt($("#runRepeat").value, 10) || 1, 1), 1000);
  try {
    const out = $("#runOutput");
    out.innerHTML = "";
    updateJumpLatestBtn();
    // Build item cards matching the server's expansion order: selection repeated
    // N times, grouped by iteration. Indices must line up so run events target
    // the right card.
    const flows = state.flows.filter((f) => flowIds.includes(f.id));
    const total = flows.length * repeat;
    let idx = 0;
    for (let it = 0; it < repeat; it++) {
      for (const f of flows) { out.appendChild(itemCard(f, idx, repeat > 1 ? it + 1 : null, total)); idx++; }
    }
    // With several tests in one run, keep a running pass/fail tally pinned on top —
    // the per-item badges are scattered down a long, mostly-collapsed log.
    if (total > 1) {
      const tally = el("div", "run-tally"); tally.id = "runTally";
      out.insertBefore(tally, out.firstChild);
      renderTally();
    }
    // A repeated batch gets a live status banner (run number + timings) pinned at
    // the top of the output.
    if (repeat > 1) startRepeatStatus(repeat, flows.length);
    const { runId } = await api("/api/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serial: state.activeSerial, flowIds, repeat }) });
    state.currentRunId = runId;
    setRunActive(true);
  } catch (e) { toast(e.message, true); }
}
function setRunActive(active) {
  // Both Run buttons (the pinned one and the one under the list) are the same action.
  for (const b of document.querySelectorAll(".run-go")) b.disabled = active;
  // Stays visible either way — greyed out (rather than hidden) when there's
  // nothing to stop, so the control doesn't jump around in the layout.
  $("#stopBtn").disabled = !active;
  if (active) startLiveMirror();
  else {
    stopRepeatStatus();
    // The mirror keeps polling (it follows the device, not the run), but the mini
    // half only ever updates when the engine reads a tree — so it is now older.
    setLiveMiniHead("Mini LCD · last read of the run (may pre-date the frame above)");
  }
}

// ---------- Live device mirror ----------
// Whenever a device is connected — run or no run — poll its screen and show it in
// the run aside. Frames are loaded sequentially (each fetch waits for the previous image
// to finish) so a slow screencap can never pile up requests behind the engine's
// own adb traffic. A cache-busting counter (not Date.now — keeps it simple and
// deterministic) forces the browser to re-fetch each frame.
const MIRROR_INTERVAL_MS = 1200;
const mirror = { on: false, timer: null, seq: 0, misses: 0, miniAt: 0, lastMini: null };
// A tree dump is far heavier than a screencap, so the mini half refreshes slowly.
const MINI_INTERVAL_MS = 4000;
// No frame yet (or lost): show the placeholder with a reason instead of a broken image.
function setLiveEmpty(msg) {
  const box = $("#liveMirror"); if (box) box.classList.add("no-frame");
  const el = $("#liveEmptyMsg"); if (el) el.textContent = msg;
}
// The mirror follows the selected device: on whenever one is connected, run or no run.
function syncLiveMirror() {
  if (state.activeSerial) startLiveMirror();
  else if (mirror.on) stopLiveMirror();
}
function startLiveMirror() {
  const box = $("#liveMirror");
  if (!box || !state.activeSerial || mirror.on) return;
  box.classList.remove("hidden", "stale");
  mirror.misses = 0;
  mirror.miniAt = 0;
  mirror.lastMini = null;
  setLiveEmpty("Waiting for the device screen…");
  mirror.on = true;
  // The mini half can't be polled: a uiautomator dump alongside the run's own is the
  // one thing these terminals reliably fail on, so it arrives as `mini-frame` events
  // off the trees the engine already dumps. Until the first one, say so.
  setLiveMiniHead("Mini LCD · drawn from the last UI read");
  drawLiveMini(null, "waiting for the first UI read");
  pollLiveMirror();
}

const setLiveMiniHead = (text) => {
  const head = $("#liveMini .live-mini-head");
  if (head) head.textContent = text;
};

// Draw the latest mini-panel frame under the live main screen.
function drawLiveMini(mini, note) {
  const box = $("#liveMini");
  if (!box) return;
  // A dump with no mini subtree is not an empty panel: uiautomator only returns the
  // top window, so a dialog on the main screen hides a subtree that is still being
  // shown. Keep the last frame we did read rather than wiping the panel.
  if (!mini && mirror.lastMini) {
    setLiveMiniHead(`Mini LCD · last read — ${note}`);
    return;
  }
  mirror.lastMini = mini;
  const canvas = miniCanvas(mini, note);
  canvas.id = "liveMiniCanvas";
  const old = $("#liveMiniCanvas");
  if (old) old.replaceWith(canvas);
  else box.appendChild(canvas);
}
function stopLiveMirror() {
  mirror.on = false;
  clearTimeout(mirror.timer);
  // Only reached when the device goes away, so there is nothing live left to show.
  const box = $("#liveMirror");
  if (box) box.classList.add("stale");
  setLiveEmpty("No device connected");
}
function pollLiveMirror() {
  if (!mirror.on) return;
  const img = new Image();
  const again = () => {
    if (!mirror.on) return;
    mirror.timer = setTimeout(pollLiveMirror, MIRROR_INTERVAL_MS);
  };
  pollLiveMini();
  img.onload = () => {
    if (!mirror.on) return;
    const shown = $("#liveMirrorImg");
    if (shown) shown.src = img.src;
    mirror.misses = 0;
    $("#liveMirror")?.classList.remove("no-frame");
    again();
  };
  img.onerror = () => {
    // A miss or two is just the device mid-transition; a run of them means there is
    // nothing to mirror, so drop the last frame and say so.
    if (++mirror.misses >= 3) {
      setLiveEmpty(state.activeSerial ? "No screen from the device" : "No device connected");
    }
    again();
  };
  img.src = `/api/screen?serial=${encodeURIComponent(state.activeSerial)}&t=${++mirror.seq}`;
}
// Refresh the mini panel from a fresh tree while the UI is otherwise idle. During a
// run the engine already emits `mini-frame` off the trees it dumps, so this stays out
// of its way — the panel is live either way, just from a different source.
async function pollLiveMini() {
  if (!mirror.on || $("#runBtn").disabled) return;
  const now = performance.now();
  if (now - mirror.miniAt < MINI_INTERVAL_MS) return;
  mirror.miniAt = now;
  const serial = state.activeSerial;
  try {
    const { mini, miniNote } = await api("/api/mini?serial=" + encodeURIComponent(serial));
    if (!mirror.on || state.activeSerial !== serial || $("#runBtn").disabled) return;
    setLiveMiniHead("Mini LCD · live, drawn from the view tree");
    drawLiveMini(mini, miniNote);
  } catch { /* the dump lost a race with something else — the next tick retries */ }
}
async function stopRun() {
  if (!state.currentRunId) return;
  try {
    $("#stopBtn").disabled = true;
    await api("/api/run/" + encodeURIComponent(state.currentRunId) + "/stop", { method: "POST" });
    toast("Stopping run…");
  } catch (e) { $("#stopBtn").disabled = false; toast(e.message, true); }
}
function clearRunOutput() {
  if ($("#runBtn").disabled) return toast("Can't clear while a run is in progress", true);
  state.currentRunId = null;
  $("#runOutput").innerHTML = '<div class="empty-state">Pick one or more flows and press Run.</div>';
  const mirrorMini = $("#liveMiniCanvas");
  if (mirrorMini) mirrorMini.remove(); // the mini half is run output; the live screen is not
  mirror.lastMini = null;
  updateJumpLatestBtn();
}
function itemCard(flow, index, iteration, total) {
  // Several flows in one run: every card starts collapsed, including the one
  // running now. The header opens only that card. The n/total number stays on
  // the header so "which test is this?" is answerable without opening it —
  // the same n/total the run summary and the e-mail use.
  const multi = total > 1;
  const card = el("div", "item-card" + (multi ? " collapsed" : "")); card.id = "item-" + index;
  const head = el("div", "item-card-head");
  head.title = "Show or hide this flow's log";
  head.appendChild(el("span", "caret", "▾"));
  head.onclick = () => card.classList.toggle("collapsed");
  if (multi) head.appendChild(el("span", "item-num", `${index + 1}/${total}`));
  head.appendChild(el("span", "name", iteration ? `${flow.name} #${iteration}` : flow.name));
  const badge = el("span", "badge pending", "pending"); badge.id = "badge-" + index;
  head.appendChild(badge);
  card.appendChild(head);
  // Progress against this flow's average run time. The bar is only meaningful once
  // there is an average to compare with; without one we just count elapsed time up.
  const t = state.timings[flow.id];
  const dur = el("div", "item-dur");
  dur.id = "dur-" + index;
  dur.dataset.avg = t && t.avgMs ? String(t.avgMs) : "";
  dur.innerHTML =
    '<div class="rs-track"><div class="rs-fill"></div></div>' +
    '<div class="item-dur-text"></div>';
  card.appendChild(dur);
  card.appendChild(el("div", "step-log", "")).id = "log-" + index;
  const shots = el("div", "shots"); shots.id = "shots-" + index;
  card.appendChild(shots);
  return card;
}
// The per-flow duration bar. One shared ticker drives whichever item is running:
// width is elapsed against that flow's average, so a run tracking its usual pace
// sits near the middle when it is halfway through.
const itemTimer = { index: null, startTs: 0, handle: null };

function startItemTimer(index) {
  stopItemTimer();
  Object.assign(itemTimer, { index, startTs: Date.now(), handle: setInterval(renderItemTimer, 250) });
  renderItemTimer();
}
function stopItemTimer() {
  if (itemTimer.handle) clearInterval(itemTimer.handle);
  itemTimer.handle = null;
}
function renderItemTimer() {
  const box = $("#dur-" + itemTimer.index);
  if (!box) return stopItemTimer();
  const elapsed = Date.now() - itemTimer.startTs;
  const avg = Number(box.dataset.avg) || 0;
  paintItemDur(box, elapsed, avg, avg && elapsed > avg ? "over" : "");
}
// Shared by the live ticker and the final figure on item-end.
function paintItemDur(box, ms, avg, tone) {
  const fill = box.querySelector(".rs-fill");
  const text = box.querySelector(".item-dur-text");
  if (fill) fill.style.width = (avg ? Math.min(100, (ms / avg) * 100) : 0) + "%";
  box.className = "item-dur " + (tone || "");
  if (!text) return;
  const parts = [fmtDuration(ms)];
  if (avg) {
    parts.push("of avg " + fmtDuration(avg));
    const delta = ms - avg;
    parts.push((delta >= 0 ? "+" : "−") + fmtDuration(Math.abs(delta)));
  } else {
    parts.push("no average yet");
  }
  text.textContent = parts.join(" · ");
}

function setBadge(index, status) {
  const b = $("#badge-" + index);
  if (b) { b.className = "badge " + status; b.textContent = status; }
}
// A finished failure is opened once, so its error line is not buried under a
// collapsed card. Nothing else is opened or closed: a card the user expanded
// stays expanded, and the one that is running stays collapsed until they open it.
function revealFailedItem(index) {
  const card = $("#item-" + index);
  if (!card) return;
  const failed = card.querySelector(".badge.failed, .badge.error");
  if (failed) card.classList.remove("collapsed");
}
// Live pass/fail count, read straight off the badges so there is no second tally
// to keep in sync.
function renderTally() {
  const box = $("#runTally");
  if (!box) return;
  const badges = [...document.querySelectorAll("#runOutput .item-card .badge")];
  const n = (...st) => badges.filter((b) => st.some((s) => b.classList.contains(s))).length;
  const passed = n("passed"), failed = n("failed", "error"), skipped = n("skipped");
  paintTally(box, passed, failed, skipped, badges.length);
}
// Shared by the live bar and the run-summary card, so the finished run reads with
// the same counts in the same words as it did while running.
function paintTally(box, passed, failed, skipped, total) {
  const bits = [`✓ ${passed} passed`, `✗ ${failed} failed`];
  if (skipped) bits.push(`${skipped} skipped`);
  bits.push(`${passed + failed + skipped} of ${total} done`);
  box.textContent = bits.join("  ·  ");
  box.className = "run-tally" + (failed ? " has-fail" : "");
  return box;
}
function addLog(index, msg, cls) {
  const log = $("#log-" + index);
  if (!log) return;
  log.appendChild(el("div", "log-line " + (cls || ""), msg));
  scrollRunToBottom();
}
function isRunNearBottom() {
  const out = $("#runOutput");
  if (!out) return true;
  return out.scrollHeight - out.scrollTop - out.clientHeight < 80;
}
function scrollRunToBottom() {
  const out = $("#runOutput");
  if (!out) return;
  // Only follow if the user is already near the bottom, so we don't
  // interrupt them while they've scrolled up to read earlier output.
  if (isRunNearBottom()) out.scrollTop = out.scrollHeight;
  updateJumpLatestBtn();
}
function updateJumpLatestBtn() {
  const btn = $("#jumpLatestBtn");
  if (btn) btn.classList.toggle("hidden", isRunNearBottom());
}

// ---------- Repeat-run live status ----------
// When a run repeats the selection N times, show a live banner with the current
// run number ("Running run 20 of 100"), how long the current run is taking, the
// last/average run time, and the total elapsed time. Timing is all client-side:
// each iteration is `perIter` flow items, so item events mark the boundaries.
const repeatRun = { active: false, repeat: 1, perIter: 1, startTs: 0, iterStartTs: 0, currentIter: 0, iterDurations: [], timer: null };

function fmtDuration(ms) {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return s.toFixed(1) + "s";
  const m = Math.floor(s / 60);
  return `${m}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

function startRepeatStatus(repeat, perIter) {
  if (repeatRun.timer) clearInterval(repeatRun.timer);
  Object.assign(repeatRun, { active: true, repeat, perIter: perIter || 1, startTs: Date.now(), iterStartTs: 0, currentIter: 0, iterDurations: [], timer: null });
  const bar = el("div", "repeat-status"); bar.id = "repeatStatus";
  bar.innerHTML =
    '<div class="rs-line"><span class="rs-run" id="rsRun"></span>' +
    '<div class="rs-track"><div class="rs-fill" id="rsFill"></div></div></div>' +
    '<div class="rs-times" id="rsTimes"></div>';
  const out = $("#runOutput");
  out.insertBefore(bar, out.firstChild);
  renderRepeatStatus();
  repeatRun.timer = setInterval(renderRepeatStatus, 250);
}

function renderRepeatStatus() {
  const runEl = $("#rsRun");
  if (!runEl) return;
  const done = repeatRun.iterDurations.length;
  runEl.textContent = `Running run ${Math.max(1, repeatRun.currentIter)} of ${repeatRun.repeat}`;
  const fill = $("#rsFill");
  if (fill) fill.style.width = Math.min(100, (done / repeatRun.repeat) * 100) + "%";
  const now = Date.now();
  const avg = done ? repeatRun.iterDurations.reduce((a, b) => a + b, 0) / done : null;
  const parts = [];
  if (repeatRun.iterStartTs) parts.push(`this run ${fmtDuration(now - repeatRun.iterStartTs)}`);
  if (done) parts.push(`last ${fmtDuration(repeatRun.iterDurations[done - 1])}`);
  if (avg != null) parts.push(`avg ${fmtDuration(avg)}`);
  parts.push(`total ${fmtDuration(now - repeatRun.startTs)}`);
  const times = $("#rsTimes");
  if (times) times.textContent = parts.join(" · ");
}

// Called from item events to track iteration boundaries.
function repeatOnItemStart(index) {
  if (!repeatRun.active) return;
  if (index % repeatRun.perIter === 0) repeatRun.iterStartTs = Date.now(); // first item of a new iteration
  repeatRun.currentIter = Math.floor(index / repeatRun.perIter) + 1;
  renderRepeatStatus();
}
function repeatOnItemEnd(index) {
  if (!repeatRun.active || !repeatRun.iterStartTs) return;
  const endIter = Math.floor(index / repeatRun.perIter) + 1;
  const lastOfIter = (index + 1) % repeatRun.perIter === 0;
  // Only record when the iteration that started is the one ending (guards against
  // skipped items after a stop, whose iteration never actually ran).
  if (lastOfIter && endIter === repeatRun.currentIter) {
    repeatRun.iterDurations.push(Date.now() - repeatRun.iterStartTs);
    repeatRun.iterStartTs = 0;
    renderRepeatStatus();
  }
}

function stopRepeatStatus() {
  if (repeatRun.timer) { clearInterval(repeatRun.timer); repeatRun.timer = null; }
  if (!repeatRun.active) return;
  repeatRun.active = false;
  const done = repeatRun.iterDurations.length;
  const total = Date.now() - repeatRun.startTs;
  const avg = done ? repeatRun.iterDurations.reduce((a, b) => a + b, 0) / done : null;
  const bar = $("#repeatStatus");
  if (bar) bar.classList.add("done");
  const runEl = $("#rsRun");
  if (runEl) runEl.textContent = `Finished ${done} of ${repeatRun.repeat} run(s)`;
  const fill = $("#rsFill");
  if (fill) fill.style.width = Math.min(100, (done / repeatRun.repeat) * 100) + "%";
  const times = $("#rsTimes");
  if (times) {
    const parts = [`total ${fmtDuration(total)}`];
    if (avg != null) parts.push(`avg ${fmtDuration(avg)}`);
    times.textContent = parts.join(" · ");
  }
}

// A capture is both screens: the main LCD as photographed, and — for NTR runs — the
// mini panel drawn from the view tree dumped with it, since adb cannot photograph
// that one. Showing only the main image would hide half of what the terminal did.
// Web runs have no second panel, so the pair is the single image.
function shotPair(d) {
  const wrap = el("div", "shot-pair");
  const main = el("div", "shot-half");
  main.appendChild(el("div", "shot-lbl", "Main LCD" + (d.name ? " · " + d.name : "")));
  const img = el("img");
  img.src = d.url;
  img.onclick = () => window.open(d.url);
  img.onload = scrollRunToBottom;
  main.appendChild(img);
  wrap.appendChild(main);
  if (d.mini || d.miniNote) {
    const half = el("div", "shot-half");
    // "unknown" is what a panel with no resource-ids reports (the Android 12 unit):
    // no point labelling the drawing with it.
    const view = d.mini && d.mini.view !== "unknown" ? " · " + d.mini.view : "";
    half.appendChild(el("div", "shot-lbl", `Mini LCD${view} (drawn)`));
    half.appendChild(miniCanvas(d.mini, d.miniNote));
    wrap.appendChild(half);
  }
  return wrap;
}

function handleRunEvent(m) {
  // Ahead of the run-id guard: the actions timeline is about the device, so it
  // should still fill in for a run this tab didn't start (or one already going
  // when the page was reloaded).
  recordRunAction(m);
  if (m.runId !== state.currentRunId) return;
  const d = m.data || {};
  const idx = d.itemIndex;
  switch (m.event) {
    case "item-start": repeatOnItemStart(d.index); setBadge(d.index, "running"); startItemTimer(d.index); break;
    case "step-start": addLog(idx, `▶ ${d.index + 1}. ${stepSentence(d.step)}`, "step"); break;
    case "log": addLog(idx, `   ${d.message}`); break;
    // The mini panel's current content, off the tree the engine just read.
    case "mini-frame": drawLiveMini(d.mini, d.miniNote); break;
    case "ab-capture": {
      addLog(idx, `   🅰🅱 "${d.label}": variant ${d.variantId}`);
      const shots = $("#shots-" + idx);
      // An A/B sample is a capture like any other — show the pair, not just the id.
      if (shots) {
        shots.appendChild(shotPair({ ...d, name: `A/B ${d.label} · ${String(d.variantId || "").slice(0, 8)}` }));
        scrollRunToBottom();
      }
      break;
    }
    case "step-end":
      if (d.status === "failed") addLog(idx, `   ✗ ${d.error}`, "fail");
      break;
    case "screenshot": {
      const shots = $("#shots-" + idx);
      if (shots) { shots.appendChild(shotPair(d)); scrollRunToBottom(); }
      break;
    }
    case "item-end": {
      setBadge(d.index, d.status);
      revealFailedItem(d.index);
      // Freeze the bar on the real server-side duration rather than whatever the
      // browser ticker happened to reach.
      stopItemTimer();
      const box = $("#dur-" + d.index);
      if (box && d.durationMs != null) {
        const avg = Number(box.dataset.avg) || 0;
        paintItemDur(box, d.durationMs, avg, d.status === "passed" ? "done" : "");
      } else if (box) {
        box.classList.add("done");
      }
      if (d.status === "skipped") addLog(d.index, "— skipped (run stopped)", "");
      else if (d.error) addLog(d.index, d.error, "fail");
      else if (d.status === "passed") addLog(d.index, "✓ passed", "pass");
      repeatOnItemEnd(d.index);
      renderTally();
      break;
    }
    case "failure-report": {
      const shots = $("#shots-" + d.index);
      if (shots && d.failure) { shots.parentNode.insertBefore(failureBox(m.runId, d.failure), shots); revealFailedItem(d.index); }
      break;
    }
    case "run-stopping":
      $("#stopBtn").disabled = true;
      addLog(idx, "   Stop requested — finishing current step…");
      break;
    case "run-end":
      setRunActive(false);
      stopItemTimer();
      loadFlows(); // this run just added samples — refresh last/avg in the picker
      renderRunSummary(state.currentRunId);
      toast("Run " + d.status);
      loadHistory();
      renderAbReportForRun(state.currentRunId);
      break;
    case "run-error":
      setRunActive(false);
      toast("Run error: " + d.error, true);
      break;
  }
}

// ---------- A/B report ----------
// After a run ends, fetch it (for the persisted abCaptures) and append a report
// showing which variant each run saw and how often each variant appeared overall.
async function renderAbReportForRun(runId) {
  if (!runId) return;
  try {
    const run = await api("/api/runs/" + encodeURIComponent(runId));
    renderAbReport(run);
  } catch { /* report is best-effort */ }
}
function renderAbReport(run) {
  const caps = (run && run.abCaptures) || [];
  if (!caps.length) return;
  const out = $("#runOutput");
  // Group samples by A/B test label (e.g. "credit-card").
  const byLabel = {};
  for (const c of caps) (byLabel[c.label || "ab"] ||= []).push(c);

  const card = el("div", "ab-report");
  const head = el("div", "ab-report-head");
  head.appendChild(el("h3", null, "A/B Report"));
  const showBtn = el("button", "btn small", "📺 Show on terminal");
  showBtn.title = "Open this report in the browser on the device screen";
  showBtn.onclick = async () => {
    try {
      await api(`/api/runs/${encodeURIComponent(run.id)}/show-on-device`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serial: state.activeSerial }) });
      toast("Opening report on the terminal…");
    } catch (e) { toast(e.message, true); }
  };
  head.appendChild(showBtn);
  card.appendChild(head);
  for (const [label, list] of Object.entries(byLabel)) {
    // Count how many runs saw each variant.
    const counts = {};
    for (const c of list) counts[c.variantId] = (counts[c.variantId] || 0) + 1;
    const variants = [...new Set(list.map((c) => c.variantId))];

    card.appendChild(el("div", "ab-report-label", `${label} — ${list.length} run(s), ${variants.length} variant(s)`));

    // Variant distribution summary: one thumbnail + count per distinct variant.
    const dist = el("div", "ab-variants");
    for (const v of variants.sort((a, b) => counts[b] - counts[a])) {
      const sample = list.find((c) => c.variantId === v);
      const cell = el("div", "ab-variant");
      const img = el("img"); img.src = sample.url; img.loading = "lazy"; img.onclick = () => openLightbox(sample.url);
      cell.appendChild(img);
      const pct = Math.round((counts[v] / list.length) * 100);
      cell.appendChild(el("div", "ab-variant-meta", `${counts[v]}× (${pct}%)<br><span class="mono">${v.slice(0, 8)}</span>`));
      dist.appendChild(cell);
    }
    card.appendChild(dist);

    // Per-run breakdown: which variant each run saw + its overall count.
    const rows = el("div", "ab-runs");
    list.slice().sort((a, b) => (a.itemIndex ?? 0) - (b.itemIndex ?? 0)).forEach((c) => {
      const row = el("div", "ab-run-row");
      const img = el("img"); img.src = c.url; img.loading = "lazy"; img.onclick = () => openLightbox(c.url);
      row.appendChild(img);
      row.appendChild(el("div", "ab-run-meta",
        `<b>Run #${(c.itemIndex ?? 0) + 1}</b> — variant <span class="mono">${c.variantId.slice(0, 8)}</span> · seen <b>${counts[c.variantId]}×</b> across all runs`));
      rows.appendChild(row);
    });
    card.appendChild(rows);
  }
  out.appendChild(card);
  scrollRunToBottom();
}

// ---------- Run summary ----------
// Rendered when a run finishes: per-flow pass/fail and duration plus the run’s
// totals. Earns its place when a run holds several flows (or a repeat), where the
// per-item badges are scattered down a long log.
async function renderRunSummary(runId) {
  let run;
  try { run = await api("/api/runs/" + encodeURIComponent(runId)); } catch { return; }
  const items = run.items || [];
  if (!items.length) return;
  const count = (st) => items.filter((i) => i.status === st).length;
  const passed = count("passed"), failed = count("failed") + count("error"), skipped = count("skipped");
  const total = run.startedAt && run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : null;

  const card = el("div", "run-report");
  const head = el("div", "run-report-head");
  head.appendChild(el("h3", null, "Run summary"));
  // Counts live in the tally line below; the head carries the wall-clock total.
  if (total != null) head.appendChild(el("span", "run-report-sub", "total " + fmtDuration(total)));
  // Re-run just what broke. Flow ids ride on the button so the cloned copy in the
  // summary modal works too (cloneNode drops listeners — see the delegated handler).
  const failedIds = [...new Set(items.filter((i) => i.status === "failed" || i.status === "error").map((i) => i.flowId).filter(Boolean))];
  if (failedIds.length) {
    const again = el("button", "btn small primary rerun-failed", `⟳ Rerun ${failedIds.length} failed`);
    again.dataset.flows = failedIds.join(",");
    again.style.marginLeft = "auto";
    head.appendChild(again);
  }
  card.appendChild(head);
  // End-of-run question: re-run only what failed? Same delegated .rerun-failed
  // handler as the head button; «לא» just dismisses (see .rerun-dismiss below).
  if (failedIds.length) {
    const ask = el("div", "rerun-ask");
    ask.dir = "rtl";
    ask.appendChild(el("span", "rerun-ask-q", `${failed} ${failed === 1 ? "טסט נכשל" : "טסטים נכשלו"}. להריץ שוב רק את אלה שנכשלו?`));
    const yes = el("button", "btn small primary rerun-failed", "הרץ שוב את הנכשלים");
    yes.dataset.flows = failedIds.join(",");
    ask.appendChild(yes);
    ask.appendChild(el("button", "btn small rerun-dismiss", "לא"));
    card.appendChild(ask);
  }
  card.appendChild(paintTally(el("div"), passed, failed, skipped, items.length));

  items.forEach((it, i) => {
    const row = el("div", "run-report-row");
    if (items.length > 1) row.appendChild(el("span", "item-num", `${i + 1}/${items.length}`));
    row.appendChild(el("span", "badge " + it.status, it.status));
    const name = el("span", "run-report-name");
    name.textContent = it.name || it.flowId; // flow names are user text — no innerHTML
    row.appendChild(name);
    row.appendChild(el("span", "run-report-dur", it.durationMs != null ? fmtDuration(it.durationMs) : "—"));
    card.appendChild(row);
    if (it.error) {
      const err = el("div", "run-report-err");
      err.textContent = it.error;
      card.appendChild(err);
    }
    if (it.failure) card.appendChild(failureBox(run.id, it.failure));
  });
  // Ahead of the A/B card, so the verdict is what you read first.
  const out = $("#runOutput");
  out.insertBefore(card, out.querySelector(".ab-report")); // null appends
  scrollRunToBottom();

  // Same card, popped as a modal so the verdict finds you even when you have
  // scrolled away or are on another tab. The inline copy stays behind, so the run
  // output is still complete once this is dismissed.
  const body = $("#summaryModalBody");
  body.replaceChildren(card.cloneNode(true));
  $("#summaryModal").classList.remove("hidden");
}

// A failed test's report (server/failure-report.js): failed step, expected vs
// actual, and the screenshot taken at the moment of failure, with a link to the
// test's artifacts. All user/device text goes in via textContent.
function failureBox(runId, f) {
  const box = el("div", "fail-box");
  const rows = el("div", "fail-rows");
  const add = (k, v, cls) => {
    rows.appendChild(el("span", "fail-k", k));
    const val = el("span", "fail-v " + (cls || ""));
    val.textContent = v;
    rows.appendChild(val);
  };
  add("Failed step", `${f.step != null ? "Step " + f.step : "Final check"}${f.screen ? " · on the \"" + f.screen + "\" screen" : ""}`);
  add("Expected", f.expected, "exp");
  add("Actual", f.actual, "act");
  box.appendChild(rows);
  if (f.screenshot) {
    const url = `/runs/${encodeURIComponent(runId)}/${f.screenshot}`;
    const img = el("img", "fail-thumb");
    img.src = url; img.title = "Screen at the moment of failure — click to enlarge";
    img.onclick = () => openLightbox(url);
    box.appendChild(img);
  }
  if (f.artifactDir) {
    const a = el("a", "fail-link", "report.txt");
    a.href = `/runs/${encodeURIComponent(runId)}/${f.artifactDir}/report.txt`; a.target = "_blank";
    box.appendChild(a);
  }
  if (f.video) {
    const v = el("a", "fail-link", "failure.mp4 (video)");
    v.href = `/runs/${encodeURIComponent(runId)}/${f.video}`; v.target = "_blank";
    box.appendChild(v);
    if (f.videoBytes != null && f.videoBytes <= 10 * 1024 * 1024) {
      const p = document.createElement("video"); p.controls = true; p.preload = "metadata"; p.src = v.href;
      p.style.cssText = "display:block;max-width:420px;margin-top:6px"; box.appendChild(p);
    }
  } else {
    box.appendChild(el("span", "fail-link", "Video: " + (f.videoNote || "missing")));
  }
  return box;
}

// ---------- History ----------
async function loadHistory() {
  state.history = await api("/api/runs");
  renderHistory();
}

// Per test, across every kept run: how often it passed, how long it takes, and
// its last few results. Answers "is this test reliable?", which the run-by-run
// list cannot without reading every row.
function renderHistoryByTest(list, wrap) {
  const byFlow = new Map();
  // list is newest first, so the first item seen per flow is its latest result.
  for (const r of list) {
    for (const it of r.items || []) {
      const key = it.flowId || it.name;
      if (!key) continue;
      let g = byFlow.get(key);
      if (!g) byFlow.set(key, (g = { name: it.name || key, flowId: it.flowId, total: 0, passed: 0, failed: 0, skipped: 0, durations: [], recent: [], lastAt: r.startedAt }));
      g.total++;
      if (it.status === "passed") g.passed++;
      else if (it.status === "failed" || it.status === "error") g.failed++;
      else if (it.status === "skipped") g.skipped++;
      if (it.status === "passed" && it.durationMs > 0) g.durations.push(it.durationMs);
      if (g.recent.length < 5) g.recent.push({ status: it.status, at: r.startedAt, durationMs: it.durationMs });
    }
  }
  // Flakiest first: what needs attention is at the top.
  const groups = [...byFlow.values()].sort((a, b) => b.failed - a.failed || a.name.localeCompare(b.name));
  for (const g of groups) {
    const row = el("div", "hist-row");
    const last = g.recent[0];
    row.appendChild(el("span", "badge " + (last ? last.status : "pending"), last ? last.status : "—"));

    const main = el("div", "hist-main");
    const top = el("div", "hist-top");
    const name = el("span"); name.textContent = g.name; // flow names are user text
    top.appendChild(name);
    main.appendChild(top);

    const rate = Math.round((g.passed / g.total) * 100);
    const avg = g.durations.length ? Math.round(g.durations.reduce((a, b) => a + b, 0) / g.durations.length) : null;
    const parts = [`${g.passed}/${g.total} passed (${rate}%)`];
    if (g.failed) parts.push(`${g.failed} failed`);
    if (g.skipped) parts.push(`${g.skipped} skipped`);
    if (avg != null) parts.push("avg " + fmtDuration(avg));
    if (g.lastAt) parts.push("last " + new Date(g.lastAt).toLocaleString());
    main.appendChild(el("div", "hist-summary", parts.join(" · ")));

    // Same squares as the Run picker, oldest on the left.
    const dots = el("div", "run-flow-runs");
    for (const r of [...g.recent].reverse()) {
      const dot = el("span", "run-dot " + r.status);
      dot.title = `${r.status}${r.at ? " · " + new Date(r.at).toLocaleString() : ""}`;
      dots.appendChild(dot);
    }
    main.appendChild(dots);
    row.appendChild(main);
    wrap.appendChild(row);
  }
}

// Two views over the same fetched history: run by run, or rolled up per test.
function renderHistory() {
  const list = state.history || [];
  const wrap = $("#historyList");
  wrap.innerHTML = "";
  $("#histByTest").textContent = state.historyByTest ? "Group by run" : "Group by test";
  if (!list.length) { wrap.appendChild(el("div", "empty-state", "No runs yet.")); return; }
  if (state.historyByTest) return renderHistoryByTest(list, wrap);
  for (const r of list) {
    const row = el("div", "hist-row");

    const badge = el("span", "badge " + r.status, r.status);
    row.appendChild(badge);

    const main = el("div", "hist-main");

    const top = el("div", "hist-top");
    top.appendChild(el("span", "rid", r.id));
    top.appendChild(el("span", "rid hist-time", new Date(r.startedAt).toLocaleString()));
    main.appendChild(top);

    // One-line roll-up: counts, duration, device, A/B samples.
    const s = r.summary || {};
    const parts = [];
    if (s.total) parts.push(`${s.passed}/${s.total} passed`);
    if (s.failed) parts.push(`${s.failed} failed`);
    if (s.skipped) parts.push(`${s.skipped} skipped`);
    if (s.durationMs != null) parts.push(fmtDuration(s.durationMs));
    if (r.deviceSerial) parts.push(nameForSerial(r.deviceSerial) || r.deviceSerial);
    if (s.abSamples) parts.push(`${s.abSamples} A/B sample${s.abSamples === 1 ? "" : "s"}`);
      if (parts.length) main.appendChild(el("div", "hist-summary", parts.join(" · ")));

    // A/B distribution per label: variant counts + percentage of runs.
    for (const t of s.ab || []) {
      const dist = t.variants
        .map((v) => {
          const pct = Math.round((v.count / t.total) * 100);
          return `<span class="ab-chip"><span class="mono">${v.id.slice(0, 8)}</span> ${v.count}× (${pct}%)</span>`;
        })
        .join(" ");
      main.appendChild(el("div", "hist-ab", `<b>${t.label}</b> ${dist}`));
    }

    main.appendChild(el("div", "hist-flows", r.items.map((i) => `${i.name} [${i.status}]`).join(" · ")));
    row.appendChild(main);

    // Both screens for every capture this run made. The Run tab's copy is gone as
    // soon as the next run starts; this page is built from the persisted run.
    if (s.screens) {
      const screens = el("a", "btn small", `Screens (${s.screens})`);
      screens.href = "/api/runs/" + encodeURIComponent(r.id) + "/screens";
      screens.target = "_blank";
      screens.title = "Main LCD + mini panel for each captured screen";
      row.appendChild(screens);
    }

    const del = el("button", "btn small danger", "Delete");
    del.title = "Delete this run from history";
    del.onclick = () => deleteRun(r.id);
    row.appendChild(del);

    wrap.appendChild(row);
  }
}
async function deleteRun(id) {
  if (!confirm(`Delete run ${id} from history?`)) return;
  try {
    await api("/api/runs/" + encodeURIComponent(id), { method: "DELETE" });
    await loadHistory();
    toast("Run deleted");
  } catch (e) { toast(e.message, true); }
}
async function clearHistory() {
  if (!confirm("Clear all run history? (currently running runs are kept)")) return;
  try {
    const { removed } = await api("/api/runs", { method: "DELETE" });
    await loadHistory();
    toast(`Cleared ${removed} run${removed === 1 ? "" : "s"}`);
  } catch (e) { toast(e.message, true); }
}
function exportHistory() {
  // The endpoint responds with a Content-Disposition attachment, so a plain
  // navigation triggers the browser download without leaving the page.
  window.location = "/api/runs/export.xlsx";
}

// ---------- Restart ----------
async function restartApp() {
  if (!confirm("Restart the application?\nThe server relaunches and this page reloads once it's back."))
    return;
  const btn = $("#restartApp");
  btn.disabled = true;
  try {
    await api("/api/restart", { method: "POST" });
  } catch {
    // The server drops the connection as it exits — expected, ignore.
  }
  toast("Restarting… reconnecting when the server is back.");
  waitForServerAndReload();
}
function waitForServerAndReload(attempt = 0) {
  setTimeout(async () => {
    try {
      const r = await fetch("/api/devices", { cache: "no-store" });
      if (r.ok) return location.reload();
    } catch {
      /* server still down */
    }
    if (attempt < 60) waitForServerAndReload(attempt + 1);
    else toast("Server did not come back — check the console.", true);
  }, 500);
}

// ---------- Logs (live logcat) ----------
const LOG_ORDER = ["V", "D", "I", "W", "E", "F"]; // logcat priority, low → high
const MAX_LOG_LINES = 5000; // cap kept in memory / DOM so long streams don't blow up

// Does a line survive the current level + text filters? Continuation lines
// (no parsed level) always pass the level filter so multi-line messages/stack
// traces stay attached to their error.
// Noise exclusion. Unlike the level/text filters (which are just views over the
// buffer), excluded lines are dropped on arrival: chatty spam like MediaTek's
// "[CDS]EAGAIN in Recvfrom" fires several times a second and would otherwise
// evict the lines you actually care about from the capped buffer.
function excludeTerms() {
  return state.logs.exclude.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
}
function isNoise(entry, terms) {
  if (!terms.length) return false;
  const line = entry.line.toLowerCase();
  return terms.some((t) => line.includes(t));
}

// Drop excluded lines, carrying the decision onto the unprefixed continuation
// lines that follow (a multi-line exception is logged as one message, so only
// its first line carries the tag — dropping just that would orphan the trace).
// `carry` is the previous batch's trailing decision, so it survives batching.
function stripNoise(entries, terms, carry = false) {
  const kept = [];
  let lastExcluded = carry;
  for (const e of entries) {
    if (e.level) lastExcluded = isNoise(e, terms);
    else if (!lastExcluded) lastExcluded = isNoise(e, terms); // untagged line judged on its own text
    if (!lastExcluded) kept.push(e);
  }
  return { kept, lastExcluded };
}

function logLineMatches(entry) {
  const lf = state.logs.levelFilter;
  if (lf !== "all" && entry.level) {
    if (LOG_ORDER.indexOf(entry.level) < LOG_ORDER.indexOf(lf)) return false;
  }
  const tf = state.logs.textFilter.trim().toLowerCase();
  if (tf && !entry.line.toLowerCase().includes(tf)) return false;
  return true;
}

// Tag out of a threadtime line: "… 8648 8721 W MALI    : message" -> "MALI".
const LOG_TAG_RE = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+[VDIWEF]\s+(.*?)\s*:\s/;
const logTag = (line) => (line.match(LOG_TAG_RE) || [])[1] || null;

// The app logs its auth headers in full. Mask them so a shared screenshot of this
// pane doesn't hand out working credentials.
const SECRET_HEADER = /((?:X-Authorization-AppCard|AppCard-Partner-API-key|Authorization)\s*:\s*)(\S+)/gi;
const maskSecrets = (line) => line.replace(SECRET_HEADER, (_, k) => k + "••••••••");

function makeLogRow(entry) {
  const row = el("div", "log-line" + (entry.level ? " lvl-" + entry.level : ""));
  row.textContent = maskSecrets(entry.line);
  // Chatty tags are discovered one at a time while reading the log, so make
  // silencing one a single gesture instead of a trip to the exclude box.
  const tag = logTag(entry.line);
  if (tag) {
    row.title = `Double-click to hide "${tag}"`;
    row.ondblclick = () => hideTag(tag);
  }
  return row;
}

// Add a tag to the exclude list and purge what's already buffered, so the effect
// is immediate rather than only applying to lines that arrive later.
function hideTag(tag) {
  const terms = excludeTerms();
  if (!terms.includes(tag.toLowerCase())) {
    state.logs.exclude = state.logs.exclude.trim() ? `${state.logs.exclude.trim()}, ${tag}` : tag;
    $("#logsExclude").value = state.logs.exclude;
  }
  const before = state.logs.lines.length;
  state.logs.lines = stripNoise(state.logs.lines, excludeTerms()).kept;
  state.logs.dropped += before - state.logs.lines.length;
  renderLogsFull();
  toast(`Hiding "${tag}"`);
}

// Append the visible subset of `entries` to the output, trimming the DOM to the
// cap and autoscrolling if enabled. `entries` is either the whole backlog (full
// re-render) or just the newly-arrived lines (incremental).
function appendLogRows(entries) {
  const out = $("#logsOutput");
  if (!out) return;
  const frag = document.createDocumentFragment();
  for (const e of entries) if (logLineMatches(e)) frag.appendChild(makeLogRow(e));
  highlightIn(frag, searchLogs.q); // mark new rows before they enter the DOM
  if (frag.childElementCount) {
    // Drop the empty-state placeholder on first real content.
    const placeholder = out.querySelector(".empty-state");
    if (placeholder) placeholder.remove();
    out.appendChild(frag);
    while (out.childElementCount > MAX_LOG_LINES) out.removeChild(out.firstChild);
    if (state.logs.autoscroll) out.scrollTop = out.scrollHeight;
    if (searchLogs.q) searchLogs.refresh();
  }
  updateLogCount();
}

function renderLogsFull() {
  if (state.logs.mode === "actions") { renderActionsFull(); return; }
  const out = $("#logsOutput");
  if (!out) return;
  out.innerHTML = "";
  if (!state.logs.lines.length) {
    out.appendChild(el("div", "empty-state", state.logs.streaming
      ? (state.logs.pkg
          ? `Streaming… waiting for output from ${state.logs.pkg}.`
          : "Streaming… waiting for output from the device.")
      : "Select a device and press Start to stream logcat from the NTR."));
    updateLogCount();
    return;
  }
  appendLogRows(state.logs.lines);
  // Buffered lines that the level/text filter hides would otherwise look like a
  // dead stream — the exact confusion an empty pane causes. Say what's happening.
  if (!out.childElementCount) {
    out.appendChild(el("div", "empty-state",
      `${state.logs.lines.length} line(s) buffered, but none match the current ` +
      `Level (${$("#logsLevel")?.selectedOptions[0]?.text || state.logs.levelFilter})` +
      `${state.logs.textFilter ? ` and Filter ("${state.logs.textFilter}")` : ""} setting.`));
  }
}

function updateLogCount() {
  const c = $("#logsCount");
  if (!c) return;
  if (state.logs.mode === "actions") {
    const n = state.actions.items.length;
    // Name the raw backlog too, so it's obvious the other views aren't empty.
    c.textContent = `${n} action${n === 1 ? "" : "s"}` +
      (state.logs.lines.length ? ` · ${state.logs.lines.length} log lines` : "");
    return;
  }
  const n = state.logs.lines.length;
  // Always show what was suppressed — a debugging view must never hide data silently.
  c.textContent = `${n} line${n === 1 ? "" : "s"}` +
    (state.logs.dropped ? ` · ${state.logs.dropped} hidden` : "");
}

function updateLogsControls() {
  const btn = $("#logsToggle");
  const dot = $("#logsDot");
  if (btn) {
    btn.textContent = state.logs.streaming ? "■ Stop" : "▶ Start";
    btn.classList.toggle("primary", !state.logs.streaming);
    btn.classList.toggle("danger", state.logs.streaming);
  }
  if (dot) dot.classList.toggle("on", state.logs.streaming);

  // Surface whether the package filter actually resolved to a running process —
  // otherwise an empty log looks like a broken stream rather than a stopped app.
  const st = $("#logsPkgStatus");
  if (st) {
    // Rebuilt from scratch each time, so the mode classes have to be restated —
    // dropping them would strand the element visible in Full log.
    st.className = "logs-pkg-status logs-when-pkg" + (state.logs.mode === "full" ? " hidden" : "");
    if (!state.logs.streaming || !state.logs.pkg) st.textContent = "";
    else if (state.logs.pids.length) {
      st.textContent = `pid ${state.logs.pids.join(", ")}`;
      st.classList.add("on");
    } else {
      st.textContent = "app not running — waiting…";
      st.classList.add("warn");
    }
  }
}

// ---------- Log view modes ----------
// Three views over the same stream. "actions" is the default because it answers
// the question people actually open this tab with — what happened on the terminal —
// while the raw views stay one click away for when that isn't enough.
//   actions : curated timeline (flow steps + terminal-side events)
//   app     : raw logcat for the package in the App box, level/exclude filters applied
//   full    : raw logcat for every process, unfiltered
const LOG_MODE_KEY = "ntr.logsMode";
// The raw-logcat knobs (package, level, filters, mini watch, buffer) live on a
// second row that stays folded away until someone asks for it.
const LOG_ADV_KEY = "ntr.logsAdvanced";
function setLogsAdvanced(on) {
  $("#logsAdv").classList.toggle("hidden", !on);
  const btn = $("#logsAdvToggle");
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-expanded", String(on));
  btn.textContent = on ? "⚙ Less" : "⚙ More";
  try { localStorage.setItem(LOG_ADV_KEY, on ? "1" : ""); } catch { /* private mode — defaults are fine */ }
}
const isRawMode = () => state.logs.mode !== "actions";

// "Full log" means full: switching in drops the level and noise filters, and
// switching out puts back exactly what was there, so neither view quietly
// inherits the other's idea of what's worth showing.
let rawFilterStash = null;

function setLogMode(mode) {
  if (!["actions", "app", "full"].includes(mode) || mode === state.logs.mode) return;
  const wasPkg = logModePkg();
  if (mode === "full") {
    rawFilterStash = { level: state.logs.levelFilter, exclude: state.logs.exclude };
    state.logs.levelFilter = "all";
    state.logs.exclude = "";
  } else if (state.logs.mode === "full" && rawFilterStash) {
    state.logs.levelFilter = rawFilterStash.level;
    state.logs.exclude = rawFilterStash.exclude;
    rawFilterStash = null;
  }
  state.logs.mode = mode;
  try { localStorage.setItem(LOG_MODE_KEY, mode); } catch { /* private mode — the default is fine */ }
  applyLogMode();
  // Full log needs the server to stop filtering by pid, the others need it to
  // start again — that filter is chosen when the logcat process is spawned.
  if (state.logs.streaming && logModePkg() !== wasPkg) startLogs();
  renderLogsFull();
}

// Which package the server should filter on for the current mode ("" = every process).
function logModePkg() {
  if (state.logs.mode === "full") return "";
  return ($("#logsPackage")?.value || "").trim();
}

function applyLogMode() {
  const mode = state.logs.mode;
  document.querySelectorAll("#logsModes .mode-btn").forEach((b) =>
    b.classList.toggle("on", b.dataset.mode === mode));
  // Only show the controls that do something in this mode — a level dropdown
  // above a curated timeline is an invitation to wonder why it does nothing.
  document.querySelectorAll(".logs-when-raw").forEach((n) => n.classList.toggle("hidden", !isRawMode()));
  document.querySelectorAll(".logs-when-pkg").forEach((n) => n.classList.toggle("hidden", mode === "full"));
  const lvl = $("#logsLevel");
  if (lvl) lvl.value = state.logs.levelFilter;
  const exc = $("#logsExclude");
  if (exc) exc.value = state.logs.exclude;
}

// ---------- User-actions timeline ----------
const MAX_ACTIONS = 3000;
const ACTION_KINDS = {
  tap:    { icon: "👆", cls: "act-do" },
  type:   { icon: "⌨",  cls: "act-do" },
  key:    { icon: "⎆",  cls: "act-do" },
  swipe:  { icon: "↔",  cls: "act-do" },
  screen: { icon: "📺", cls: "act-screen" },
  http:   { icon: "🌐", cls: "act-http" },
  flow:   { icon: "▶",  cls: "act-flow" },
  app:    { icon: "●",  cls: "act-app" },
  assert: { icon: "✓",  cls: "act-ok" },
  pass:   { icon: "✓",  cls: "act-ok" },
  fail:   { icon: "✗",  cls: "act-fail" },
  error:  { icon: "⚠",  cls: "act-fail" },
  wait:   { icon: "⏳", cls: "act-muted" },
  note:   { icon: "·",  cls: "act-muted" },
};

// threadtime prefix, split into the parts the timeline needs: tid, level, tag, message.
const TT_PARTS = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+(\d+)\s+([VDIWEF])\s+(.*?)\s*:\s?(.*)$/;
const LOG_TS_RE = /^(\d\d)-(\d\d)\s+(\d\d):(\d\d):(\d\d)\.(\d{3})/;

// threadtime timestamps carry no year, so assume the current one — and step back a
// year if that lands in the future (a December log read in January).
function deviceTsMs(line) {
  const m = line.match(LOG_TS_RE);
  if (!m) return null;
  const now = Date.now();
  const at = (year) => new Date(year, +m[1] - 1, +m[2], +m[3], +m[4], +m[5], +m[6]).getTime();
  let t = at(new Date().getFullYear());
  if (t - now > 86400000) t = at(new Date().getFullYear() - 1);
  return t;
}

// The terminal's clock is its own — hours off from this machine in practice. Learn
// the offset from the live stream so log-derived and run-derived entries can share
// one timeline instead of interleaving two unrelated clocks.
function noteDeviceClock(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const t = deviceTsMs(entries[i].line);
    if (t != null) { state.logs.clockOffset = Date.now() - t; return; }
  }
}

function hostTs(line) {
  const dev = deviceTsMs(line);
  if (dev == null) return Date.now();
  return state.logs.clockOffset == null ? dev : dev + state.logs.clockOffset;
}

const fmtClock = (ts) => new Date(ts).toTimeString().slice(0, 8);

// `screen` marks which of the terminal's two screens an action belongs to:
// "main" (the 800x1280 Android display), "mini" (the 480x320 vendor LCD), or
// "device" for anything that isn't a screen at all — HTTP, app lifecycle, errors.
function addAction(kind, text, ts, screen) {
  if (!text) return;
  const items = state.actions.items;
  const at = ts || Date.now();
  // Repeated identical lines (a retrying call, a spamming error) say nothing new.
  const last = items[items.length - 1];
  if (last && last.text === text && at - last.ts < 1000) return;
  const entry = { ts: at, kind, text, screen: screen || null };
  items.push(entry);
  if (items.length > MAX_ACTIONS) items.splice(0, items.length - MAX_ACTIONS);
  if (state.logs.mode === "actions") appendActionRows([entry]);
}

const shortPath = (url) => String(url || "").replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "") || "/";
// Drop the "[AppCard-BG-1] " thread prefix the app puts on every line.
const stripThread = (s) => s.replace(/^\[[^\]]*\]\s*/, "");

// Derive timeline entries from raw log lines. Runs before the log view's filters,
// so hiding a tag in App log never blanks the timeline.
function feedActions(entries) {
  for (const e of entries) {
    const line = e.line.replace(/\r+$/, "");
    const m = line.match(TT_PARTS);
    if (!m) continue;
    const [, tid, level, tag, msg] = m;
    const ts = hostTs(line);

    if (tag === "Terminal") {
      const ok = msg.match(OKHTTP_PREFIX);
      if (ok) {
        const t = stripTiming(ok[1]);
        let r;
        if ((r = t.match(/^-->\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)/))) {
          state.actions.pendingHttp.set(tid, { method: r[1], path: shortPath(r[2]) });
          continue;
        }
        if ((r = t.match(/^<--\s+(\d{3})\b/))) {
          const req = state.actions.pendingHttp.get(tid);
          state.actions.pendingHttp.delete(tid);
          const ms = t.match(/\((\d+)ms/);
          const path = req ? req.path : shortPath((t.match(/\s(https?:\/\/\S+)/) || [])[1]);
          addAction(r[1][0] === "2" ? "http" : "error",
            `${req ? req.method : "HTTP"} ${path} → ${r[1]}${ms ? ` · ${ms[1]}ms` : ""}`, ts, "device");
        }
        continue; // headers, body and END HTTP are payload, not action
      }
      if (/---\s*Starting the app\s*---/.test(msg)) { addAction("app", "App started on the terminal", ts, "device"); continue; }
      if (/---\s*onResume Main\s*---/.test(msg)) { addAction("app", "Terminal UI resumed", ts, "device"); continue; }
      if (/^\[MQTT Call:[^\]]*\]\s*Connected$/.test(msg)) { addAction("app", "Connected to the AppCard broker", ts, "device"); continue; }
      if (level === "E" || level === "F") addAction("error", stripThread(msg), ts, "device");
      continue;
    }

    // The app logs nothing when a button is pressed, but the platform's list view
    // does — it names the clicked view and its index in the grid. That's the only
    // trace a hand-driven tap leaves, so take it where it's offered. The bounds in
    // that line are relative to the list, not the screen, so they are left out
    // rather than shown next to run-step taps that really are screen coordinates.
    if (tag === "AbsListView") {
      const r = msg.match(/performItemClick view=([\w.$]+)\{[^}]*\}(?:.*?position=(\d+))?/);
      // Marked "main": the digitizer only covers the Android display, and the main
      // subtree wins hit-testing over the mini one it overlaps, so a touch the
      // platform reports here landed on the main screen.
      if (r) addAction("tap", `Tapped ${r[1].split(".").pop()}${r[2] ? ` · item ${r[2]}` : ""}`, ts, "main");
      continue;
    }

    if (level === "E" && (tag === "AndroidRuntime" || tag === "FATAL")) addAction("error", `${tag}: ${msg}`, ts, "device");
  }
}

// Flow-runner events. The engine already describes each step in words ("Tap
// phone_1 @ (400,720)"); this only has to sort those words into a kind.
const STEP_LOG_KINDS = [
  [/^Optional tap skipped/i, "note"],
  [/^Tap\b/i, "tap"],
  [/^(Type|Enter number)\b/i, "type"],
  [/^Press key\b/i, "key"],
  [/^Swipe\b/i, "swipe"],
  [/^(Waiting for|Screen\b|Keypad\b|URL now:)/i, "screen"],
  [/^Wait\b/i, "wait"],
  [/^(Launching|Force-stopping|Session reset|Test ended)/i, "app"],
  [/^Assert/i, "assert"],
];
const classifyStepLog = (msg) => (STEP_LOG_KINDS.find(([re]) => re.test(msg)) || [null, "note"])[1];

function recordRunAction(m) {
  const d = m.data || {};
  switch (m.event) {
    case "run-start":
      addAction("flow", `Run started${Array.isArray(d.flows) ? ` — ${d.flows.length} flow(s)` : ""}`);
      break;
    case "item-start": addAction("flow", `Flow "${d.name}"`); break;
    // The engine tags each step with the screen it acted on; a mini-screen line is
    // a state report rather than an action, so it renders as one.
    case "log":
      addAction(d.screen === "mini" && /^Mini screen:/.test(d.message || "")
        ? "screen" : classifyStepLog(d.message || ""), d.message, undefined, d.screen);
      break;
    case "ab-capture":
      addAction("note", `A/B "${d.label}": variant ${d.variantId}${d.mini ? ` · mini: ${d.mini.view}` : ""}`);
      break;
    case "step-end": if (d.status === "failed") addAction("fail", d.error || "Step failed"); break;
    // A capture covers both panels, so name the mini view it caught alongside it.
    case "screenshot":
      addAction("note", `Screenshot: ${d.name}${d.mini ? ` · mini: ${d.mini.view}` : ""}`, undefined, "main");
      break;
    case "item-end":
      if (d.status === "passed") addAction("pass", "Flow passed");
      else if (d.status === "skipped") addAction("note", "Flow skipped — run stopped");
      else addAction("fail", `Flow failed${d.error ? ": " + d.error : ""}`);
      break;
    case "run-end": addAction("flow", `Run ${d.status}`); break;
    case "run-error": addAction("fail", `Run error: ${d.error}`); break;
  }
}

function actionRow(a) {
  const spec = ACTION_KINDS[a.kind] || ACTION_KINDS.note;
  const row = el("div", "act-row " + spec.cls);
  row.appendChild(el("span", "t", fmtClock(a.ts)));
  // Which screen this happened on. Kept in a fixed-width column so the timeline
  // can be read down the badges alone.
  const scr = el("span", "sc sc-" + (a.screen || "none"));
  scr.textContent = a.screen === "device" ? "•" : (a.screen || "");
  scr.title = a.screen === "mini" ? "Mini LCD (480x320 vendor panel)"
    : a.screen === "main" ? "Main screen (800x1280 Android display)"
    : a.screen === "device" ? "Device-wide — not tied to a screen" : "";
  row.appendChild(scr);
  row.appendChild(el("span", "i", spec.icon));
  const text = el("span", "x");
  text.textContent = maskSecrets(a.text); // log-derived text is device-controlled
  row.appendChild(text);
  return row;
}

function appendActionRows(items) {
  const out = $("#logsOutput");
  if (!out || state.logs.mode !== "actions") return;
  const frag = document.createDocumentFragment();
  for (const a of items) frag.appendChild(actionRow(a));
  highlightIn(frag, searchLogs.q);
  const placeholder = out.querySelector(".empty-state");
  if (placeholder) placeholder.remove();
  out.appendChild(frag);
  while (out.childElementCount > MAX_ACTIONS) out.removeChild(out.firstChild);
  if (state.logs.autoscroll) out.scrollTop = out.scrollHeight;
  if (searchLogs.q) searchLogs.refresh();
  updateLogCount();
}

function renderActionsFull() {
  const out = $("#logsOutput");
  if (!out) return;
  out.innerHTML = "";
  if (!state.actions.items.length) {
    out.appendChild(el("div", "empty-state",
      "Nothing yet. Run a flow and its steps appear here as it drives the terminal" +
      (state.logs.streaming
        ? ", alongside the calls, restarts and errors the terminal reports."
        : " — press ▶ Start as well, to capture what the terminal itself does.")));
    updateLogCount();
    return;
  }
  appendActionRows(state.actions.items);
}

// The mini panel emits nothing to logcat, so the server polls its view tree and
// pushes a frame here whenever the content changes (see the mini watcher in
// server/index.js). Only fires outside a run — during one the engine reports the
// same transitions from the trees it is already dumping.
function handleMiniScreenMsg(m) {
  addAction("screen",
    `${m.initial ? "Mini screen showing" : "Mini screen"}: ${m.view}${m.detail ? ` — ${m.detail}` : ""}`,
    undefined, "mini");
}

// Watching costs a UI-tree dump every few seconds, so it follows the log stream:
// on while streaming (unless unticked), off the moment streaming stops.
async function setMiniWatch(on) {
  const want = on && !!state.activeSerial;
  try {
    await api("/api/mini-screen/watch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(want ? { serial: state.activeSerial, on: true } : { on: false }),
    });
  } catch { /* best-effort: the timeline still gets everything else */ }
}

function handleLogcatMsg(m) {
  if (m.type === "logcat-status") {
    state.logs.streaming = m.streaming;
    state.logs.pids = m.pids || [];
    if (m.streaming) state.logs.pkg = m.pkg || "";
    updateLogsControls();
    if (!state.logs.lines.length) renderLogsFull(); // refresh empty-state text
    return;
  }
  // m.type === "logcat": a batch of { line, level } entries
  let lines = m.lines || [];
  if (!lines.length) return;
  // Both parsers run before filtering: neither the session panel nor the actions
  // timeline may depend on what the log view happens to be hiding.
  noteDeviceClock(lines); // live batch — so the device clock can be mapped to this one
  feedSession(lines);
  feedActions(lines);
  const terms = excludeTerms();
  if (terms.length) {
    const { kept, lastExcluded } = stripNoise(lines, terms, state.logs.noiseCarry);
    state.logs.noiseCarry = lastExcluded;
    state.logs.dropped += lines.length - kept.length;
    lines = kept;
    if (!lines.length) { updateLogCount(); return; }
  }
  state.logs.lines.push(...lines);
  if (state.logs.lines.length > MAX_LOG_LINES)
    state.logs.lines.splice(0, state.logs.lines.length - MAX_LOG_LINES);
  // Keep buffering in every mode — switching to a raw view shows the history rather
  // than starting from whatever arrives next — but only draw the view that's open.
  if (isRawMode()) appendLogRows(lines);
  else updateLogCount();
}

async function startLogs() {
  if (!state.activeSerial) { toast("No device selected", true); return; }
  const pkg = logModePkg(); // "" in Full log — the server then keeps every process
  try {
    const r = await api("/api/logcat/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serial: state.activeSerial, pkg }),
    });
    state.logs.streaming = true;
    state.logs.pkg = r.pkg || "";
    state.logs.pids = r.pids || [];
    updateLogsControls();
    setMiniWatch($("#logsMiniWatch")?.checked);
    if (!state.logs.lines.length) renderLogsFull();
  } catch (e) {
    toast("Logcat: " + e.message, true);
  }
}

// Fill the package box with whatever app is on screen right now — saves having
// to know the exact package name of the terminal build under test.
async function useForegroundPackage() {
  if (!state.activeSerial) { toast("No device selected", true); return; }
  try {
    const { pkg } = await api("/api/foreground-package?serial=" + encodeURIComponent(state.activeSerial));
    if (!pkg) { toast("Could not detect the foreground app", true); return; }
    $("#logsPackage").value = pkg;
    toast("Filtering on " + pkg);
    if (state.logs.streaming) await startLogs(); // re-point the running stream
  } catch (e) {
    toast("Foreground app: " + e.message, true);
  }
}

async function stopLogs() {
  try { await api("/api/logcat/stop", { method: "POST" }); } catch { /* ignore */ }
  await setMiniWatch(false); // never leave the device being polled after Stop
  state.logs.streaming = false;
  updateLogsControls();
}

function toggleLogs() {
  if (state.logs.streaming) stopLogs(); else startLogs();
}

function clearLogs() {
  state.logs.lines = [];
  state.logs.dropped = 0;
  state.logs.noiseCarry = false;
  state.actions = { items: [], pendingHttp: new Map() };
  clearSession();
  renderLogsFull();
}

// Reflect the current server-side stream state when the tab opens (e.g. it was
// left running, or another client started it).
async function openLogs() {
  updateLogsControls();
  renderLogsFull();
  try {
    const s = await api("/api/logcat/status");
    state.logs.streaming = s.streaming;
    state.logs.pids = s.pids || [];
    if (s.streaming) {
      state.logs.pkg = s.pkg || "";
      $("#logsPackage").value = s.pkg || "";
    }
    updateLogsControls();
  } catch { /* ignore */ }
}

// ---------- Search (highlight + jump; distinct from the filters, which hide) ----------
// Each pane gets its own independent search — the log stream and the parsed
// session data are usually being searched for different things at once.

// Wrap every occurrence of `q` in a <mark>. Works on a live element or a detached
// fragment, so freshly streamed rows can be highlighted before they're inserted.
function highlightIn(root, q) {
  if (!q) return;
  const needle = q.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      if (!n.nodeValue || !n.nodeValue.toLowerCase().includes(needle)) return NodeFilter.FILTER_REJECT;
      if (n.parentNode.nodeName === "MARK") return NodeFilter.FILTER_REJECT;
      // Never highlight inside the match-count badges this search itself writes,
      // or searching "match"/a digit would feed on its own output.
      if (n.parentElement?.closest(".hitn")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);
  for (const node of targets) {
    const text = node.nodeValue;
    const frag = document.createDocumentFragment();
    let i = 0;
    for (;;) {
      const at = text.toLowerCase().indexOf(needle, i);
      if (at === -1) break;
      if (at > i) frag.appendChild(document.createTextNode(text.slice(i, at)));
      const mk = el("mark", "search-hit");
      mk.textContent = text.slice(at, at + q.length);
      frag.appendChild(mk);
      i = at + q.length;
    }
    if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
    node.parentNode.replaceChild(frag, node);
  }
}

// A match can sit inside a collapsed card or a closed <details> — the text is in
// the DOM (so it is found and marked) but not visible. Open every ancestor that
// hides it, recording card state so a re-render doesn't slam it shut again.
function revealHit(node) {
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (p.tagName === "DETAILS") p.open = true;
    if (p.classList?.contains("sess-card") && p.classList.contains("collapsed")) {
      p.classList.remove("collapsed");
      const title = p.querySelector(".sess-card-head .t")?.textContent;
      if (title) state.session.expanded.add(title);
    }
  }
}

function clearMarks(root) {
  for (const mk of root.querySelectorAll("mark.search-hit")) {
    mk.parentNode.replaceChild(document.createTextNode(mk.textContent), mk);
  }
  root.normalize(); // re-join the split text nodes so the next pass sees whole strings
}

// One searcher bound to one pane and its own controls.
function createSearch(cfg) {
  const S = { q: "", hits: [], idx: -1 };
  const root = () => $(cfg.root);

  // Recollect hits in DOM order. Keeps the current match if it survived the
  // re-render, so streaming doesn't yank you back to the top.
  function refresh(keepCurrent = true) {
    const r = root();
    const prev = keepCurrent ? S.hits[S.idx] : null;
    S.hits = r ? [...r.querySelectorAll("mark.search-hit")] : [];
    S.idx = prev && S.hits.includes(prev) ? S.hits.indexOf(prev) : S.hits.length ? 0 : -1;
    annotateCards();
    paint(false);
  }

  // Cards start collapsed, so show how many matches each one is hiding —
  // otherwise a "1/17" counter with a blank pane reads as broken.
  function annotateCards() {
    const r = root();
    if (!r) return;
    for (const card of r.querySelectorAll(".sess-card")) {
      const n = card.querySelectorAll("mark.search-hit").length;
      let badge = card.querySelector(".sess-card-head .hitn");
      if (!n) { badge?.remove(); continue; }
      if (!badge) {
        badge = el("span", "sess-badge hitn");
        card.querySelector(".sess-card-head")?.appendChild(badge);
      }
      badge.textContent = `${n} match${n === 1 ? "" : "es"}`;
    }
  }

  function paint(scroll = true) {
    for (const h of S.hits) h.classList.remove("current");
    const cur = S.hits[S.idx];
    if (cur) {
      cur.classList.add("current");
      // Reveal even when not scrolling: after a re-render the ancestors are new
      // elements, so the current match would otherwise be hidden again.
      revealHit(cur);
      if (scroll) cur.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    const c = $(cfg.count);
    if (c) c.textContent = S.q ? (S.hits.length ? `${S.idx + 1}/${S.hits.length}` : "0/0") : "";
  }

  function run(q) {
    S.q = q;
    const r = root();
    if (!r) return;
    clearMarks(r);
    highlightIn(r, q);
    refresh(false);
    if (S.hits.length) paint(true);
  }

  function step(delta) {
    if (!S.hits.length) return;
    S.idx = (S.idx + delta + S.hits.length) % S.hits.length;
    paint(true);
  }

  // Call after the pane re-renders (marks are lost with the old DOM).
  function afterRender() {
    if (!S.q) return;
    const r = root();
    if (!r) return;
    highlightIn(r, S.q);
    refresh();
  }

  function wire() {
    const input = $(cfg.input);
    if (!input) return;
    let timer = null;
    input.oninput = (e) => {
      clearTimeout(timer);
      const q = e.target.value;
      timer = setTimeout(() => run(q), 180); // debounce: the log pane can hold 5000 rows
    };
    input.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      clearTimeout(timer);
      if (S.q !== e.target.value) run(e.target.value);
      else step(e.shiftKey ? -1 : 1);
    };
    const next = $(cfg.next), prev = $(cfg.prev);
    if (next) next.onclick = () => step(1);
    if (prev) prev.onclick = () => step(-1);
  }

  return { state: S, run, step, refresh, afterRender, wire, get q() { return S.q; } };
}

const searchLogs = createSearch({
  root: "#logsOutput", input: "#logsSearch", count: "#logsSearchCount",
  prev: "#logsSearchPrev", next: "#logsSearchNext",
});
const searchSession = createSearch({
  root: "#sessionBody", input: "#sessionSearch", count: "#sessionSearchCount",
  prev: "#sessionSearchPrev", next: "#sessionSearchNext",
});

// ---------- Session panel (backend payloads parsed out of the log) ----------
// The terminal app logs its full OkHttp traffic under the "Terminal" tag, so the
// catalog/config the NTR fetches at login can be reconstructed from the stream.
// Calls run concurrently, so exchanges are keyed by thread id — line order alone
// interleaves several responses together.
const TT_FULL = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+(\d+)\s+[VDIWEF]\s+(.*?)\s*:\s?(.*)$/;
const OKHTTP_PREFIX = /^\[OkHttp[^\]]*\]\s*(.*)$/;

// The app's EventListener interleaves timing markers ("0.849 responseBodyStart")
// with the body text; they cling to the start/end of a line.
function stripTiming(text) {
  let t = text;
  let m;
  while ((m = /^\d+\.\d+\s+[A-Za-z]+/.exec(t))) t = t.slice(m[0].length);
  while ((m = /\d+\.\d+\s+[A-Za-z]+$/.exec(t))) t = t.slice(0, m.index);
  return t.trim();
}

// Salvage complete items out of a body that logcat cut at its ~4KB message limit.
// Returns whole array elements only — a half-written object is dropped, never guessed.
function scanItems(s, from) {
  const items = [];
  let i = from;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (s[i] === "]" || i >= s.length) break;
    if (s[i] !== "{") {
      // scalar array (e.g. a list of ids) — take values up to the cut
      const end = s.indexOf(",", i);
      const chunk = s.slice(i, end === -1 ? s.length : end).replace(/[\]}].*$/, "");
      if (end === -1) break; // last one may be partial; drop it
      try { items.push(JSON.parse(chunk)); } catch {}
      i = end + 1;
      continue;
    }
    let depth = 0, inStr = false, esc = false, start = i;
    for (; i < s.length; i++) {
      const c = s[i];
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (c === "{") depth++;
      else if (c === "}") { depth--; if (!depth) { i++; break; } }
    }
    if (depth) break; // truncated mid-object
    try { items.push(JSON.parse(s.slice(start, i))); } catch { break; }
  }
  return items;
}

// Close a JSON document the log cut in half, so the half that survived is still
// readable. Android caps a log payload at 4068 bytes and the device configuration
// is ~13KB, so its body is ALWAYS a fragment — and until now the only salvage
// path below handled arrays, which left every merchant/branch/lane setting
// (objects) unreadable. Walks the text tracking string and escape state, cuts at
// the last comma that sat on a container boundary, and closes what is still open.
function repairJson(raw) {
  const stack = [];
  let inStr = false, esc = false, cut = -1, cutStack = null, deepCut = -1, deepStack = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (esc) { esc = false; continue; }
    if (inStr) { if (c === BACKSLASH) esc = true; else if (c === DQUOTE) inStr = false; continue; }
    if (c === DQUOTE) { inStr = true; continue; }
    if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") stack.pop();
    else if (c === "," && stack.length) {
      // Prefer a cut between elements over one inside the element being written:
      // stopping mid-element would render a reward or coupon with half its fields
      // and no sign that the rest existed. Depth 2 is where both real shapes
      // separate their elements - {"rewards":[item, item  and  {"merchant":{k, k.
      // ponytail: depth<=2 heuristic; track per-depth boundaries if a payload
      // ever nests its list deeper than one section.
      if (stack.length <= 2) { cut = i; cutStack = stack.slice(); }
      else if (cut < 0) { deepCut = i; deepStack = stack.slice(); }
    }
  }
  if (cut < 0 && deepCut >= 0) { cut = deepCut; cutStack = deepStack; } // nothing shallower survived
  if (cut < 0 || !cutStack) return null;
  try { return JSON.parse(raw.slice(0, cut) + cutStack.reverse().join("")); } catch { return null; }
}
const DQUOTE = String.fromCharCode(34), BACKSLASH = String.fromCharCode(92);

function parseBody(raw) {
  if (!raw) return { value: null, partial: false };
  try { return { value: JSON.parse(raw), partial: false }; } catch { /* truncated */ }
  const repaired = repairJson(raw);
  if (repaired && typeof repaired === "object") return { value: repaired, partial: true };
  const out = {};
  const re = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*\[/g;
  let m;
  while ((m = re.exec(raw))) {
    const items = scanItems(raw, m.index + m[0].length);
    if (items.length) out[m[1]] = items;
  }
  if (!Object.keys(out).length && raw.trimStart().startsWith("[")) {
    const items = scanItems(raw, raw.indexOf("[") + 1);
    if (items.length) return { value: items, partial: true };
  }
  return Object.keys(out).length ? { value: out, partial: true } : { value: null, partial: true };
}

// Feed raw log lines through the exchange state machine. Runs before the noise
// filters so hiding a tag in the log view never blanks the session panel.
function feedSession(entries) {
  const S = state.session;
  let changed = false;
  for (const e of entries) {
    // Defensive: a stray trailing \r (adb on Windows emits "\r\r\n") makes every
    // regex anchored with "$" fail silently. The server strips it; belt and braces.
    const m = e.line.replace(/\r+$/, "").match(TT_FULL);
    if (!m || m[2] !== "Terminal") continue;
    // The AWS IoT thing name identifies this terminal in its device shadow — the
    // only place body logging can be switched on (see bodyLoggingNotice).
    if (!S.thing) {
      const thingMatch = m[3].match(/\$aws\/things\/([^/\s]+)\/shadow/)
        || m[3].match(/^\[MQTT Call:\s*([^\]]+)\]/);
      if (thingMatch) { S.thing = thingMatch[1].trim(); changed = true; }
    }
    const o = m[3].match(OKHTTP_PREFIX);
    if (!o) continue;
    const tid = m[1];
    const t = stripTiming(o[1]);
    if (!t) continue;

    let r;
    if ((r = t.match(/^-->\s+(GET|POST|PUT|PATCH|DELETE)\s+(\S+)/))) {
      const ex = { method: r[1], url: r[2], path: r[2].replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, ""),
                   status: null, body: [], declared: null, phase: "req", parsed: null, partial: false,
                   reqHeaders: {} }; // kept so a truncated body can be re-fetched in full
      S.byTid.set(tid, ex);
      S.exchanges.push(ex);
      changed = true;
      continue;
    }
    const ex = S.byTid.get(tid);
    if (!ex) continue;
    if ((r = t.match(/^<--\s+(\d{3})\b/))) { ex.status = r[1]; ex.phase = "res"; changed = true; continue; }
    if (/^-->\s+END/.test(t)) { ex.phase = "wait"; continue; }
    if ((r = t.match(/^<--\s+END HTTP(?:\s+\((\d+)-byte body\))?/))) {
      ex.declared = r[1] ? Number(r[1]) : null;
      ex.phase = "done";
      // "<-- END HTTP" is emitted only above BASIC level, so it — rather than a
      // non-empty body — is the proof that this terminal logs payloads at all.
      // Keying off the body itself would misread a run whose first few calls
      // legitimately return nothing (the analytics POSTs) as BASIC-level.
      S.sawPayloads = true;
      const raw = stripTiming(ex.body.join(""));
      ex.received = raw.length;
      const p = parseBody(raw);
      ex.parsed = p.value;
      ex.fetchedAt = new Date().toISOString();
      // Trust the size OkHttp reports over a successful parse — that's the only
      // reliable truncation signal when the cut lands on a valid boundary.
      ex.partial = p.partial || (ex.declared != null && raw.length < ex.declared);
      S.byTid.delete(tid);
      changed = true;
      continue;
    }
    const hdr = t.match(/^([A-Za-z][A-Za-z0-9-]*):\s(.*)$/);
    if (ex.phase === "req") {
      if (hdr && !/^[{[]/.test(t)) ex.reqHeaders[hdr[1]] = hdr[2]; // auth headers for replay
      continue;
    }
    if (ex.phase !== "res") continue;
    if (hdr && !/^[{[]/.test(t)) continue; // response header
    ex.body.push(t);
  }
  if (changed) renderSession();
}

// ---- rendering ----
const sessFind = (frag, exact) => {
  const list = state.session.exchanges.filter((e) =>
    e.parsed && (exact ? e.path.endsWith(frag) : e.path.includes(frag)));
  return list.length ? list[list.length - 1] : null;
};
// Same, but ignores whether a body survived the log — for payloads big enough
// that truncation can leave nothing parseable, where the card must still appear
// (with a ↻ to fetch the real thing) rather than silently vanish.
const sessFindAny = (frag) => {
  const list = state.session.exchanges.filter((e) => e.path.includes(frag));
  return list.length ? list[list.length - 1] : null;
};

function sessCard(title, count, buildBody, extra) {
  const card = el("div", "sess-card" + (state.session.expanded.has(title) ? "" : " collapsed"));
  const head = el("div", "sess-card-head");
  head.appendChild(el("span", "t", title));
  if (extra) head.appendChild(extra);
  if (count != null) head.appendChild(el("span", "n", String(count)));
  head.onclick = () => {
    const x = state.session.expanded;
    if (x.has(title)) x.delete(title); else x.add(title);
    renderSession();
  };
  card.appendChild(head);
  const body = el("div", "sess-card-body");
  buildBody(body);
  card.appendChild(body);
  return card;
}

function truncNote(ex) {
  // A replay is a new request, so it shows current data — not necessarily what the
  // terminal received at login. Say so rather than passing it off as the original.
  if (ex.fetched) return el("div", "sess-trunc",
    `✓ Re-fetched in full from the backend (${ex.received} bytes) — reflects data now, not the moment of login.`);
  if (!ex.partial) return null;
  const known = ex.declared != null ? `${ex.received} of ${ex.declared} bytes` : "cut short";
  const wrap = el("div", "sess-trunc");
  wrap.appendChild(el("span", null,
    `⚠ Android truncates log messages at ~4KB — only ${known} reached the log. `));
  if (ex.method === "GET") {
    const b = el("button", "btn small", ex.fetching ? "Fetching…" : "Fetch full");
    b.disabled = !!ex.fetching;
    b.onclick = (e) => { e.stopPropagation(); fetchFull(ex); };
    wrap.appendChild(b);
  }
  if (ex.fetchError) wrap.appendChild(el("div", "s", "Fetch failed: " + ex.fetchError));
  return wrap;
}

function kvGrid(obj, keys) {
  const dl = el("dl", "sess-kv");
  for (const k of keys || Object.keys(obj)) {
    const v = obj[k];
    if (v === undefined) continue;
    dl.appendChild(el("dt", null, k));
    let cls = null, text;
    if (typeof v === "boolean") { cls = v ? "on" : "off"; text = v ? "yes" : "no"; }
    else if (v === null || v === "") { cls = "off"; text = "—"; }
    else if (typeof v === "object") text = JSON.stringify(v);
    else text = String(v);
    const dd = el("dd", cls);
    dd.textContent = text;
    dl.appendChild(dd);
  }
  return dl;
}

// Catalog entries vary in shape per endpoint; pick the human-meaningful fields.
function itemRow(it) {
  const row = el("div", "sess-item");
  const NAME_KEYS = ["title", "name", "tag_name", "benefit_type", "description"];
  const nameKey = NAME_KEYS.find((k) => it[k]);
  const name = nameKey ? it[nameKey] : `#${it.id ?? ""}`;
  const n = el("div", "n");
  n.textContent = name;
  row.appendChild(n);
  // The curated keys lead because they are what anyone scans for; everything else
  // follows rather than being dropped, so a row is the whole item and not a
  // summary that quietly omits the field you came to check.
  const LEAD = ["subtitle", "tag_description", "expiration_date_time", "expiration_date", "balance",
                "amount", "points", "cost", "offer_type", "type", "activated", "id", "offerId"];
  const shown = new Set([...LEAD, nameKey]); // the heading already shows that one
  const bits = [];
  const push = (k) => {
    const v = it[k];
    if (v === undefined || v === null || v === "") return;
    bits.push(`${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`);
  };
  for (const k of LEAD) push(k);
  for (const k of Object.keys(it)) if (!shown.has(k)) push(k);
  if (bits.length) {
    const s = el("div", "s");
    s.textContent = bits.join(" · ");
    row.appendChild(s);
  }
  return row;
}

// "Re-fetch from the backend" for any GET-backed card. Log-derived data can be
// truncated or stale; this pulls the complete current payload (see fetchFull).
function refreshBtn(ex) {
  if (!ex || ex.method !== "GET" || !ex.url) return null;
  const b = el("button", "btn small", ex.fetching ? "…" : "↻");
  b.title = "Re-fetch this payload from the backend (complete, current data)";
  b.disabled = !!ex.fetching;
  b.onclick = (e) => { e.stopPropagation(); fetchFull(ex); };
  return b;
}

// Total scalar settings in a payload — the top-level key count badly understates
// a nested config (11 sections is really ~266 settings).
function leafCount(v) {
  if (Array.isArray(v)) return v.reduce((n, x) => n + leafCount(x), 0);
  if (v && typeof v === "object") return Object.values(v).reduce((n, x) => n + leafCount(x), 0);
  return 1;
}

// Render an arbitrarily nested config object: scalars in a grid, each nested
// object/array behind a native <details> so a 113-key section stays navigable.
function nestedInto(host, obj) {
  const scalars = {};
  const groups = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === "object") groups.push([k, v]);
    else scalars[k] = v;
  }
  if (Object.keys(scalars).length) host.appendChild(kvGrid(scalars));
  for (const [k, v] of groups) {
    const n = Array.isArray(v) ? v.length : Object.keys(v).length;
    const d = el("details", "sess-sub");
    const s = el("summary");
    s.innerHTML = `${k} <span class="n">${n}</span>`;
    d.appendChild(s);
    if (!n) d.appendChild(el("div", "s", "empty"));
    else if (Array.isArray(v)) {
      for (const it of v) {
        if (it && typeof it === "object") d.appendChild(itemRow(it));
        else d.appendChild(el("div", "s", String(it)));
      }
    } else nestedInto(d, v);
    host.appendChild(d);
  }
}

function objCard(title, ex, obj) {
  if (!obj || typeof obj !== "object") return null;
  return sessCard(title, Object.keys(obj).length, (b) => {
    nestedInto(b, obj);
    const note = truncNote(ex);
    if (note) b.appendChild(note);
  }, refreshBtn(ex));
}

// Terminal builds from 0.15 print their auth headers as blocks (unicode U+2588)
// instead of the token, so a logged request can no longer be replayed. Everything
// that re-fetches a payload has to check for a real credential rather than just a
// present header, or it builds a request fetch() rejects outright.
const MASKED = "█";
const credOf = (e) => {
  const v = e && e.reqHeaders && e.reqHeaders["X-Authorization-AppCard"];
  return v && !v.includes(MASKED) ? v : null;
};
// Worth replaying: an authenticated call to the API, whether or not the log kept
// the token — the server substitutes the credentials from Settings when it did not.
const replayableOf = (e) =>
  e && e.reqHeaders && e.reqHeaders["X-Authorization-AppCard"] && /^https:\/\/[^/]+\/baseapi\//.test(e.url || "");

function listCard(title, ex, arr) {
  if (!ex || !Array.isArray(arr)) return null;
  return sessCard(title, arr.length + (ex.partial ? "+" : ""), (body) => {
    if (!arr.length) body.appendChild(el("div", "s", "none"));
    for (const it of arr) body.appendChild(itemRow(it)); // no cap: the badge counts these, so the body must show them all
    const note = truncNote(ex);
    if (note) body.appendChild(note);
  }, refreshBtn(ex));
}

// The terminal only requests its device configuration at app start, so a plain
// login never shows it. Once any authenticated traffic has been seen we have the
// credentials and host, so request it ourselves rather than wait for a restart.
function ensureDeviceConfig() {
  const S = state.session;
  if (S.cfgRequested) return;
  if (S.exchanges.some((e) => e.path.includes("/terminal/configurations"))) return;
  const src = S.exchanges.find(replayableOf);
  if (!src) return; // no authenticated call seen yet, so no host to ask
  S.cfgRequested = true;
  const ex = {
    method: "GET",
    url: `${new URL(src.url).origin}/baseapi/1.0/terminal/configurations`,
    path: "/baseapi/1.0/terminal/configurations",
    status: null, body: [], declared: null, phase: "done",
    parsed: null, partial: true, synthetic: true,
    reqHeaders: { ...src.reqHeaders },
  };
  S.exchanges.push(ex);
  // Deferred: fetchFull re-renders, and this runs *from* renderSession — calling
  // it inline would nest a full render inside the current one, so the outer pass
  // would then append a second copy of every card.
  setTimeout(() => fetchFull(ex), 0);
}

// A terminal only logs headers and payloads when its OkHttp logging sits at BODY
// level, and that is switched on per terminal by the `http_logs_enabled` flag in
// its AWS IoT device shadow — nothing on this machine, and nothing about the
// Android version, changes it. With the flag off OkHttp logs the request and
// response lines and nothing else, so every card below silently goes missing.
// Say so, and say exactly what to change.
function bodyLoggingNotice(thing) {
  const box = el("div", "sess-notice");
  box.appendChild(el("div", "t", "This terminal is not logging response bodies"));
  box.appendChild(el("div", null,
    "Its HTTP logging is at BASIC level: the log carries one line per request and one per " +
    "response (listed under Requests below) but no headers and no payloads, so there is " +
    "nothing to parse into cards."));
  const lead = el("div");
  lead.textContent = "This is a per-terminal setting, not an Android-version one. Switch it on by "
    + "setting http_logs_enabled in this terminal's AWS IoT device shadow"
    + (thing ? ` (thing ${thing})` : "") + ":";
  box.appendChild(lead);
  const code = el("pre", "sess-notice-code");
  code.textContent = (thing ? `$aws/things/${thing}/shadow/update\n` : "")
    + '{"state":{"desired":{"http_logs_enabled":true}}}';
  box.appendChild(code);
  box.appendChild(el("div", null,
    "The app applies the shadow delta as it arrives — no restart or reinstall needed. " +
    "Re-fetching a payload with ↻ needs the terminal's auth header, which is only logged " +
    "at BODY level too, so that stays unavailable until the flag is on."));
  return box;
}

// Guard against re-entrancy: anything called from inside a render that itself
// re-renders (a fetch kicking off, say) would otherwise leave the outer pass
// appending a second copy of every card into an already-rebuilt panel.
function renderSession() {
  const S = state.session;
  if (S.rendering) return;
  S.rendering = true;
  try {
    renderSessionInner();
  } finally {
    S.rendering = false;
  }
}

function renderSessionInner() {
  const host = $("#sessionBody");
  if (!host) return;
  const S = state.session;
  ensureDeviceConfig();
  const cutCount = S.exchanges.filter((e) => e.partial && e.method === "GET").length;
  const meta = $("#sessionMeta");
  if (meta) meta.textContent = S.exchanges.length
    ? `${S.exchanges.length} request(s)${cutCount ? ` · ${cutCount} truncated` : ""}` : "";
  const fetchAllBtn = $("#sessionFetchAll");
  if (fetchAllBtn) fetchAllBtn.classList.toggle("hidden", !cutCount);
  host.innerHTML = "";
  if (!S.exchanges.length) {
    host.appendChild(el("div", "empty-state",
      "Log a customer in on the terminal — the catalog and configuration the NTR fetches will be parsed here."));
    return;
  }

  // Several responses in and still no payload logging: this terminal logs at
  // BASIC level. Three, not one — a response line and its "END HTTP" arrive in
  // the same logcat batch, but only just, and a single one in flight would flash
  // the notice on a terminal that is in fact logging fine.
  if (!S.sawPayloads && S.exchanges.filter((e) => e.status).length >= 3) {
    host.appendChild(bodyLoggingNotice(S.thing));
  }

  // Customer identity + profile
  const phone = sessFind("/customers/phone");
  const profile = state.session.exchanges.filter((e) => e.parsed && /\/customers\/\d+$/.test(e.path)).pop();
  if (phone || profile) {
    host.appendChild(sessCard("Customer", null, (b) => {
      const p = profile?.parsed || {};
      const ph = phone?.parsed || {};
      // Which store the session ran against comes from the device configuration,
      // not the customer payload — but it belongs next to "who" for context.
      const dcfg = sessFindAny("/terminal/configurations")?.parsed;
      const merchant = dcfg?.merchant;
      const branch = dcfg?.branch;
      b.appendChild(kvGrid({
        name: [p.first_name, p.last_name].filter(Boolean).join(" ") || undefined,
        customer_id: ph.customer_id,
        birthday: p.birthday,
        gender: p.gender,
        address: p.address_details ? Object.values(p.address_details).filter(Boolean).join(", ") : undefined,
        identity: ph.identity_name || ph.identity_type,
        merchant: merchant?.name ? `${merchant.name}${merchant.id != null ? ` (${merchant.id})` : ""}` : undefined,
        branch_id: branch?.id,
      }));
    }));
  }

  // Properties / configuration — kept high up: these flags decide which screens
  // the terminal shows, so they're the first thing to check against a flow.
  const feat = sessFind("/features");
  if (feat?.parsed) {
    host.appendChild(sessCard("Properties / configuration (per user)", Object.keys(feat.parsed).length, (b) => {
      b.appendChild(kvGrid(feat.parsed));
      const note = truncNote(feat);
      if (note) b.appendChild(note);
      // This endpoint returns only user-level flags. The merchant/branch/lane
      // settings that also drive behaviour live in the device configuration —
      // say so, or 33 looks suspiciously short of "all the features".
      b.appendChild(el("div", "sess-trunc",
        "These are the user-level flags only. Merchant, branch, lane and coupon settings " +
        "come from a separate call — see Device configuration below."));
    }, refreshBtn(feat)));
  }

  // Per-device configuration: merchant/branch/lane/coupon settings. ~13KB, so it
  // is always truncated in the log — the ↻ button pulls the complete payload.
  const cfg = sessFindAny("/terminal/configurations");
  // This payload (~13KB) never survives the 4KB log limit, so what's salvaged is
  // always a misleading fragment. Pull the real thing once, automatically —
  // it's a read-only GET, and a fragment here is worse than useless.
  if (cfg && cfg.partial && !cfg.fetched && !cfg.fetching && !cfg.autoFetched && cfg.method === "GET") {
    cfg.autoFetched = true; // guard: fetchFull re-renders, which re-enters here
    setTimeout(() => fetchFull(cfg, { quiet: true }), 0); // deferred — see ensureDeviceConfig
  }
  if (cfg) {
    host.appendChild(sessCard(
      "Device configuration (merchant / branch / lane)",
      cfg.parsed ? `${Object.keys(cfg.parsed).length} sections · ${leafCount(cfg.parsed)} settings` : null,
      (b) => {
        if (cfg.parsed) nestedInto(b, cfg.parsed);
        else if (cfg.fetching) b.appendChild(el("div", "s", "Fetching from the backend…"));
        else b.appendChild(el("div", "s",
          "The log carried none of this payload (~13KB, cut at 4KB). Press ↻ to fetch it in full."));
        const note = truncNote(cfg);
        if (note) b.appendChild(note);
        if (cfg.synthetic) b.appendChild(el("div", "sess-trunc",
          "The terminal requests this only at app start, so it wasn't in this session's log — " +
          "it was requested directly using the credentials from the session's other calls."));
      },
      refreshBtn(cfg)));
  }

  // Points / tier
  const loyalty = sessFind("/loyalty");
  if (loyalty?.parsed) {
    const l = loyalty.parsed;
    host.appendChild(sessCard("Points & tier", null, (b) => {
      b.appendChild(kvGrid({ tier_name: l.tier_name, tier_description: l.tier_description,
                             status_points: l.status_points, household_level: l.household_level }));
      for (const x of l.benefits || []) b.appendChild(itemRow(x));
      for (const x of l.expirations || []) b.appendChild(itemRow({ name: "expires " + x.expiration_date, amount: x.amount }));
    }));
  }

  // Catalog lists
  const add = (c) => c && host.appendChild(c);
  const rewards = sessFind("/rewards");
  add(listCard("Rewards", rewards, rewards?.parsed?.rewards));
  const offers = sessFind("/offers", true);
  add(listCard("Offers", offers, offers?.parsed?.offers));
  const coupons = sessFind("/unclipped_coupons");
  add(listCard("Unclipped coupons", coupons, coupons?.parsed?.coupons));
  const perks = sessFind("/perks");
  add(listCard("Perks", perks, perks?.parsed?.perks || perks?.parsed?.rewards));
  const sweeps = sessFind("/sweepstakes");
  add(listCard("Sweepstakes", sweeps, sweeps?.parsed?.sweepstakes || sweeps?.parsed?.benefits));
  const tags = sessFind("/tags");
  add(listCard("Tags / clubs", tags, Array.isArray(tags?.parsed) ? tags.parsed : null));
  const reserved = sessFind("/redemptions/reserved");
  add(listCard("Reserved redemptions", reserved, reserved?.parsed?.data));

  // Redeems carries three catalogs in one payload
  const redeems = sessFind("/redeems");
  if (redeems?.parsed && !Array.isArray(redeems.parsed)) {
    for (const k of ["rewards", "points_catalog", "coupons"]) {
      add(listCard("Redeemable: " + k.replace("_", " "), redeems, redeems.parsed[k]));
    }
  }

  // Raw request log — the ground truth behind everything above
  host.appendChild(sessCard("Requests", S.exchanges.length, (b) => {
    for (const e of S.exchanges) {
      const row = el("div", "sess-req");
      row.appendChild(el("span", "m", e.method));
      row.appendChild(el("span", "p", e.path));
      // Distinguish calls the terminal made from ones this tool issued itself.
      if (e.synthetic) row.appendChild(el("span", "sess-badge", "tool"));
      if (e.partial) row.appendChild(el("span", "sess-badge warn", "cut"));
      const st = el("span", "st" + (e.status && e.status[0] !== "2" ? " bad" : ""), e.status || "…");
      row.appendChild(st);
      b.appendChild(row);
    }
  }));

  searchSession.afterRender();
}

// Re-issue a truncated GET through the server using the credentials the terminal
// itself logged, and replace the salvaged fragment with the complete payload.
async function fetchFull(ex, { quiet = false } = {}) {
  if (ex.method !== "GET") { if (!quiet) toast("Only GET requests are re-fetched", true); return; }
  // A masked credential would make fetch() throw "Cannot convert argument to a
  // ByteString" before the request leaves the page, so drop it and let the server
  // substitute the one from Settings (or explain that there isn't one).
  const headers = Object.fromEntries(
    Object.entries(ex.reqHeaders || {}).filter(([, v]) => !String(v).includes(MASKED)));
  ex.fetching = true;
  renderSession();
  try {
    const r = await api("/api/http-replay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: ex.url, headers }),
    });
    let value = null;
    try { value = JSON.parse(r.body); } catch { /* leave null */ }
    if (value == null) throw new Error(`response was not JSON (${r.status}, ${r.bytes} bytes)`);
    ex.parsed = value;
    ex.partial = false;
    ex.fetched = true;
    ex.received = r.bytes;
    ex.declared = r.bytes;
    ex.fetchedAt = new Date().toISOString(); // baseline timestamp for config diffs
    if (!quiet) toast(`Fetched full ${ex.path.split("/").pop()} (${r.bytes} bytes)`);
  } catch (e) {
    ex.fetchError = e.message;
    if (!quiet) toast("Fetch failed: " + e.message, true);
  } finally {
    ex.fetching = false;
    renderSession();
  }
}

// Recursive key-by-key comparison. Nested objects are walked; arrays and scalars
// compare by value, so a reordered array counts as a change (it is one, for a
// config the terminal renders in order).
function diffConfig(before, after, prefix = "", out = []) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of [...keys].sort()) {
    const path = prefix ? `${prefix}.${k}` : k;
    const a = before ? before[k] : undefined;
    const b = after ? after[k] : undefined;
    const bothPlainObjects =
      a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b);
    if (bothPlainObjects) { diffConfig(a, b, path, out); continue; }
    const sa = JSON.stringify(a);
    const sb = JSON.stringify(b);
    if (sa === sb) continue;
    if (a === undefined) out.push({ path, kind: "added", after: sb });
    else if (b === undefined) out.push({ path, kind: "removed", before: sa });
    else out.push({ path, kind: "changed", before: sa, after: sb });
  }
  return out;
}

// `compared` distinguishes "we diffed and found nothing" from "there was nothing
// to diff" — claiming no changes when no comparison happened would be a lie.
function diffRows(changes) {
  const frag = document.createDocumentFragment();
  for (const c of changes) {
    const row = el("div", "cfg-diff-row");
    row.appendChild(el("div", "cfg-diff-path", c.path));
    row.appendChild(el("span", "sess-badge " + (c.kind === "added" ? "" : c.kind === "removed" ? "err" : "warn"), c.kind));
    const vals = el("div", "cfg-diff-vals");
    if (c.before !== undefined) {
      const b = el("span", "cfg-diff-before");
      b.textContent = c.before;
      vals.appendChild(b);
    }
    if (c.before !== undefined && c.after !== undefined) vals.appendChild(el("span", "cfg-diff-arrow", "→"));
    if (c.after !== undefined) {
      const a = el("span", "cfg-diff-after");
      a.textContent = c.after;
      vals.appendChild(a);
    }
    row.appendChild(vals);
    frag.appendChild(row);
  }
  return frag;
}

/**
 * Render the reload result. `sections` is [{ title, changes, note, compared }] —
 * one per half being tested (device configuration, per-user features), so a
 * reload reports on both rather than implying the device half is the whole story.
 */
function showConfigDiff(sections, meta) {
  const body = $("#configDiffBody");
  const title = $("#configDiffTitle");
  if (!body) return;
  body.innerHTML = "";
  const total = sections.reduce((n, s) => n + (s.changes?.length || 0), 0);
  if (title) title.textContent = total ? `Configuration changes (${total})` : "Configuration changes";
  if (meta) body.appendChild(el("p", "hint", meta));
  for (const s of sections) {
    body.appendChild(el("h3", "cfg-diff-head", s.title));
    if (s.note) body.appendChild(el("p", "hint", s.note));
    if (s.changes?.length) body.appendChild(diffRows(s.changes));
    else if (s.compared) body.appendChild(el("div", "cfg-diff-none", "No changes — identical."));
  }
  $("#configDiffModal").classList.remove("hidden");
}

// Login numbers used by the reload check. Only numbers that resolve to a real
// customer are usable: an unknown number sends the terminal into enrollment
// instead of login, and the per-user features call never fires.
const TEST_PHONE_BASE = "41323000";
const TEST_PHONE_TRIES = 6;

// Pick a test customer to log in with, no questions asked. Prefers one that
// already has a saved baseline — per-user baselines are keyed by phone, so a
// brand-new random customer every run would have nothing to compare against.
// Otherwise picks a random number and verifies it resolves to a real customer
// (an unknown number sends the terminal into enrollment, not login).
async function pickTestPhone() {
  const candidates = Array.from({ length: 10 }, (_, i) => TEST_PHONE_BASE + String(i).padStart(2, "0"));
  for (let i = candidates.length - 1; i > 0; i--) { // shuffle, so "random" really is
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  for (const n of candidates) {
    const snap = await loadSnapshot(`user:${n}`);
    if (snap?.value) return n; // known customer with a baseline → a real comparison
  }
  const src = state.session.exchanges.find(replayableOf);
  for (const n of candidates.slice(0, TEST_PHONE_TRIES)) {
    if (!src) break;
    try {
      const r = await api("/api/http-replay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: `${new URL(src.url).origin}/baseapi/1.0/customers/phone?number=${n}&iso_country_code=US`,
          headers: src.reqHeaders,
        }),
      });
      if (JSON.parse(r.body)?.customer_id) return n;
    } catch { /* try the next candidate */ }
  }
  return TEST_PHONE_BASE + "00"; // known-good fallback
}

// Persisted baselines, so "what changed" survives a page reload (see server).
async function loadSnapshot(key) {
  try { return await api("/api/config-snapshot?key=" + encodeURIComponent(key)); } catch { return null; }
}
async function saveSnapshot(key, value) {
  try {
    await api("/api/config-snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, value }),
    });
  } catch { /* a missing baseline is not worth failing the reload over */ }
}

// Wait for a *new* exchange on a path — used after a login to pick up the fresh
// per-user call rather than re-reading the one from before the restart.
function waitForNewExchange(pathFrag, previous, timeout = 60000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeout;
    const tick = () => {
      const found = sessFind(pathFrag);
      if (found && found !== previous) return resolve(found);
      if (Date.now() > deadline) return resolve(null);
      setTimeout(tick, 1000);
    };
    tick();
  });
}

// The device configuration as the backend serves it right now. Built from any
// captured credentials, so it works even if that call isn't in this session's log.
async function fetchConfigNow() {
  const src = state.session.exchanges.find(replayableOf);
  if (!src) throw new Error("no authenticated request captured yet");
  const r = await api("/api/http-replay", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: `${new URL(src.url).origin}/baseapi/1.0/terminal/configurations`, headers: src.reqHeaders }),
  });
  return { value: JSON.parse(r.body), bytes: r.bytes };
}

// Make the TERMINAL re-fetch its configuration (as opposed to ↻, which fetches
// into this panel). Restarting the app is the only reliable trigger, and it
// interrupts whatever is on screen — so confirm first. Afterwards, compare the
// configuration the terminal had been using against what the backend serves now
// and report exactly what moved.
async function reloadDeviceConfig() {
  if (!state.activeSerial) { toast("No device selected", true); return; }
  const appId = ($("#logsPackage").value || "").trim();
  if (!appId) { toast("Set the app package first", true); return; }
  const btn = $("#deviceReloadConfig");
  if (btn) { btn.disabled = true; btn.textContent = "Picking user…"; }
  try {
    // No prompt: pick a random test customer that actually exists.
    const phone = await pickTestPhone();
    const featExBefore = sessFind("/features");

    // Baselines come from disk, so they survive page reloads and server restarts —
    // and the per-user one is keyed by phone, so it is only ever compared against
    // the same customer.
    const cfgKey = `device:${state.activeSerial}`;
    const featKey = `user:${phone}`;
    const cfgSnap = await loadSnapshot(cfgKey);
    const featSnap = await loadSnapshot(featKey);

    if (btn) btn.textContent = "Restarting…";
    const reload = await api("/api/device/reload-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serial: state.activeSerial, appId, phone }),
    });

    // ---- per-user half: wait for the login to re-issue the features call ----
    const sections = [];
    let featAfter = null;
    if (btn) btn.textContent = "Logging in…";
    if (reload.login && !reload.login.ok) {
      sections.push({ title: `Per-user features (${phone})`, compared: false,
        note: `Login failed on the device: ${reload.login.error}. Only the device half was tested.` });
    } else if (!state.logs.streaming) {
      sections.push({ title: `Per-user features (${phone})`, compared: false,
        note: "Logged in, but the log stream is off — start it before reloading so the per-user call can be captured." });
    } else {
      const ex = await waitForNewExchange("/features", featExBefore, 60000);
      if (ex?.parsed) featAfter = ex.parsed;
      else sections.push({ title: `Per-user features (${phone})`, compared: false,
        note: "Logged in, but no per-user features call was seen within 60s." });
    }

    // ---- device half: what the backend serves the terminal now ----
    if (btn) btn.textContent = "Comparing…";
    let cfgAfter = null;
    let cfgBytes = 0;
    try {
      const got = await fetchConfigNow();
      cfgAfter = got.value;
      cfgBytes = got.bytes;
      const cfgEx = sessFindAny("/terminal/configurations");
      if (cfgEx) {
        Object.assign(cfgEx, { parsed: cfgAfter, partial: false, fetched: true,
          received: cfgBytes, declared: cfgBytes, fetchedAt: new Date().toISOString() });
        renderSession();
      }
    } catch (e) {
      sections.unshift({ title: "Device configuration", compared: false,
        note: `Could not fetch the device configuration to compare: ${e.message}` });
    }

    if (cfgAfter) {
      sections.unshift(cfgSnap?.value
        ? { title: "Device configuration", compared: true, changes: diffConfig(cfgSnap.value, cfgAfter),
            note: `Since the last check (${cfgSnap.savedAt.replace("T", " ").slice(0, 19)}) — now ${cfgBytes} bytes.` }
        : { title: "Device configuration", compared: false,
            note: "First check for this device — baseline saved. Change something in the backend and reload again." });
      await saveSnapshot(cfgKey, cfgAfter);
    }

    if (featAfter) {
      const section = featSnap?.value
        ? { title: `Per-user features (${phone})`, compared: true,
            changes: diffConfig(featSnap.value, featAfter),
            note: `Since the last check for this customer (${featSnap.savedAt.replace("T", " ").slice(0, 19)}) — ` +
                  `${Object.keys(featAfter).length} flags.` }
        : { title: `Per-user features (${phone})`, compared: false,
            note: `First check for this customer — baseline saved (${Object.keys(featAfter).length} flags).` };
      const idx = sections.findIndex((s) => s.title.startsWith("Per-user features"));
      if (idx >= 0) sections[idx] = section; else sections.push(section);
      await saveSnapshot(featKey, featAfter);
    }

    showConfigDiff(sections,
      `Terminal restarted and logged in as ${phone}. Compared against the last saved baseline for each half.`);
  } catch (e) {
    toast("Reload failed: " + e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "⟳ Reload on NTR"; }
  }
}

async function fetchAllTruncated() {
  const cut = state.session.exchanges.filter((e) => e.partial && e.method === "GET" && e.url);
  if (!cut.length) { toast("Nothing truncated to fetch"); return; }
  for (const ex of cut) await fetchFull(ex); // sequential: keeps the backend load gentle
}

// Pull the device's existing log buffer and run it through both the log view and
// the session parser — so a login that happened before Start still shows up.
async function loadBuffer({ quiet = false } = {}) {
  if (!state.activeSerial) { if (!quiet) toast("No device selected", true); return; }
  const pkg = logModePkg();
  const btn = quiet ? null : $("#logsLoadBuffer");
  if (btn) { btn.disabled = true; btn.textContent = "Loading…"; }
  try {
    const q = `/api/logcat/dump?serial=${encodeURIComponent(state.activeSerial)}` +
              (pkg ? `&pkg=${encodeURIComponent(pkg)}` : "");
    const r = await api(q);
    const lines = r.lines || [];
    if (!lines.length) { if (!quiet) toast("Device log buffer is empty"); return; }
    feedSession(lines);
    // No noteDeviceClock here: these lines are history, so they must be placed by
    // their own timestamps (shifted by the offset the live stream taught us),
    // not stamped as if they had just happened.
    feedActions(lines);
    const { kept } = stripNoise(lines, excludeTerms());
    state.logs.dropped += lines.length - kept.length;
    state.logs.lines.push(...kept);
    if (state.logs.lines.length > MAX_LOG_LINES)
      state.logs.lines.splice(0, state.logs.lines.length - MAX_LOG_LINES);
    // Backfilled entries are older than whatever is already on the timeline, so put
    // the list back in time order before it is drawn again.
    state.actions.items.sort((a, b) => a.ts - b.ts);
    renderLogsFull();
    if (!quiet) toast(`Loaded ${lines.length} buffered line(s)`);
  } catch (e) {
    if (!quiet) toast("Load buffer: " + e.message, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "⭯ Load buffer"; }
  }
}

// ---------- Live device configuration ----------
// Connecting a terminal should be enough to see what it is running with. Until
// now the Logs tab only filled once someone pressed Start and logged a customer
// in, so a freshly connected device showed nothing at all.
//
// The credentials are the only thing we need off the device, and they are in its
// log buffer — one dump gets them. After that the configuration comes straight
// from the backend on a timer, which is what "live" means here: the terminal
// itself only asks for /terminal/configurations at app start, so watching the
// device would show one stale copy from whenever it last booted.
const CONFIG_WATCH_MS = 60000;
let configWatch = { serial: "", timer: null };

const sessionHasCreds = () => state.session.exchanges.some(replayableOf);

async function watchDeviceConfig(serial) {
  if (configWatch.serial === serial) return; // already watching this device
  clearInterval(configWatch.timer);
  configWatch = { serial, timer: null };
  if (!serial) return;

  const tick = async () => {
    if (state.activeSerial !== configWatch.serial) return; // device changed under us
    try {
      // Dumping the whole buffer is the expensive half, so only do it until the
      // credentials turn up; from then on this is one HTTPS call per tick.
      if (!sessionHasCreds()) await loadBuffer({ quiet: true });
      if (!sessionHasCreds()) return; // no authenticated traffic logged yet
      const ex = sessFindAny("/terminal/configurations");
      if (ex) await fetchFull(ex, { quiet: true });
      else renderSession(); // ensureDeviceConfig() synthesizes the request from here
    } catch { /* device busy or gone — the next tick retries */ }
  };
  tick();
  configWatch.timer = setInterval(tick, CONFIG_WATCH_MS);
}

// ---- column resizing ----
// One draggable divider, five uses (logs session panel, run aside, flow list, and
// both screens columns). Everything they differ in is config: which pane moves,
// which edge its width is measured from, its own floor, how much room the rest of
// the row must keep, and any other sized column sharing the row.
// Returns a re-clamp function: a view that was display:none while a saved width
// was restored has to be re-measured once it is actually laid out.
function setupResizer({ bar, pane, key, def, min, keep, fromRight = false, siblings = [] }) {
  const barEl = $(bar), paneEl = $(pane);
  if (!barEl || !paneEl) return () => {};
  const box = paneEl.parentElement;

  const set = (px) => {
    // Hidden view = nothing to measure against: apply the asked-for width as-is and
    // don't store it, or restoring a saved width at startup would clamp it to the
    // minimum and overwrite what was saved.
    const laidOut = box.clientWidth > 0;
    const taken = [...box.querySelectorAll(".logs-resizer")].reduce((n, b) => n + b.offsetWidth, 0)
      + siblings.reduce((n, sel) => n + ($(sel)?.getBoundingClientRect().width || 0), 0);
    const max = laidOut ? Math.max(min, box.clientWidth - taken - keep) : Infinity;
    const w = Math.round(Math.min(Math.max(px, min), max));
    paneEl.style.flex = `0 0 ${w}px`;
    paneEl.style.width = `${w}px`;
    if (!laidOut) return;
    try { localStorage.setItem(key, String(w)); } catch { /* private mode */ }
  };
  // A pane that is currently hidden (its view, or the session panel's toggle)
  // measures 0 — leave it alone rather than shrink it to the minimum and save that.
  const clamp = () => { const w = paneEl.getBoundingClientRect().width; if (w) set(w); };

  let saved = 0;
  try { saved = Number(localStorage.getItem(key)); } catch { /* storage blocked */ }
  if (saved) set(saved);

  // The pane is anchored to one edge of the row, so that edge stays put while dragging.
  const onMove = (e) => {
    const r = paneEl.getBoundingClientRect();
    set(fromRight ? r.right - e.clientX : e.clientX - r.left);
  };
  const onUp = () => {
    barEl.classList.remove("dragging");
    document.body.classList.remove("col-resizing");
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  barEl.addEventListener("pointerdown", (e) => {
    e.preventDefault(); // don't start a text selection
    barEl.classList.add("dragging");
    document.body.classList.add("col-resizing");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
  barEl.addEventListener("dblclick", () => set(def));
  // A narrower window can leave the pane wider than the max allows — re-clamp it.
  window.addEventListener("resize", clamp);
  return clamp;
}

// Re-clamp hooks, keyed by view (see switchView / openScreens).
const resizers = {};
function setupResizers() {
  // Logs: the session panel sits right of the log stream.
  resizers.session = setupResizer({
    bar: "#logsResizer", pane: "#sessionPanel", key: "ntr.sessionPanelWidth",
    def: 460, min: 260, keep: 320, fromRight: true,
  });
  // Run: the live device view rides along with the aside, so widening it scales
  // the mirror, the mini panel and the flow list together.
  resizers.run = setupResizer({
    bar: "#runResizer", pane: "#view-run .run-select", key: "ntr.runAsideWidth",
    def: 280, min: 240, keep: 320,
  });
  resizers.flows = setupResizer({
    bar: "#flowsResizer", pane: "#view-flows .flow-list", key: "ntr.flowListWidth",
    def: 280, min: 200, keep: 420,
  });
  // Screens: sections (left) and the screen editor (right) are both sized, and the
  // gallery between them takes the rest — each has to leave room for the other.
  resizers.sections = setupResizer({
    bar: "#sectionsResizer", pane: "#view-screens .sections-side", key: "ntr.sectionsSideWidth",
    def: 200, min: 160, keep: 320, siblings: ["#screenEditCol"],
  });
  resizers.screenEdit = setupResizer({
    bar: "#screenEditResizer", pane: "#screenEditCol", key: "ntr.screenEditColWidth",
    def: 380, min: 280, keep: 320, fromRight: true, siblings: ["#view-screens .sections-side"],
  });
}

function clearSession() {
  state.session = { exchanges: [], byTid: new Map(), expanded: state.session?.expanded || new Set() };
  renderSession();
}

// ---------- WebSocket ----------
function connectWs() {
  const _tok = apiToken();
  const ws = new WebSocket(`ws://${location.host}/ws${_tok ? `?token=${encodeURIComponent(_tok)}` : ""}`);
  ws.onopen = () => $("#wsStatus").classList.add("on");
  ws.onclose = () => { $("#wsStatus").classList.remove("on"); setTimeout(connectWs, 2000); };
  ws.onmessage = (e) => {
    try {
      const m = JSON.parse(e.data);
      if (m.type === "logcat" || m.type === "logcat-status") { handleLogcatMsg(m); return; }
      if (m.type === "mini-screen") { handleMiniScreenMsg(m); return; }
      handleRunEvent(m);
    } catch {}
  };
}

// ---------- Settings ----------
// Backs the Settings tab: server/ops knobs that used to be env-var-only (see
// server/settings-store.js), plus device naming and wireless pairing —
// previously two separate topbar popups, consolidated here into one panel.
let settingsFieldsCache = [];
let settingsDirty = {}; // key -> string value staged for the next Save
let settingsFocusSerial = null; // set right before switching here to highlight one row

async function openSettings() {
  await Promise.all([renderSettingsForm(), renderAttachedDevices(), renderWirelessKnown()]);
  refreshWirelessPairHint();
  if (settingsFocusSerial) {
    const row = document.querySelector(`.settings-device-row[data-serial="${CSS.escape(settingsFocusSerial)}"]`);
    if (row) {
      row.scrollIntoView({ behavior: "smooth", block: "center" });
      row.classList.add("flash");
      setTimeout(() => row.classList.remove("flash"), 1200);
      row.querySelector("input")?.focus();
    }
    settingsFocusSerial = null;
  }
}

async function renderSettingsForm() {
  const box = $("#settingsForm");
  let fields;
  try { fields = await api("/api/settings"); }
  catch (e) {
    box.innerHTML = "";
    box.appendChild(el("div", "hint", "Could not load settings: " + e.message));
    return;
  }
  settingsFieldsCache = fields;
  settingsDirty = {};
  box.innerHTML = "";
  let lastGroup = null;
  for (const f of fields) {
    if (f.group !== lastGroup) {
      box.appendChild(el("div", "settings-group-title", f.group));
      lastGroup = f.group;
    }
    box.appendChild(renderSettingsField(f));
  }
  $("#settingsRestartNote").classList.add("hidden");
}

function renderSettingsField(f) {
  const wrap = el("div", "settings-field");
  const head = el("div", "settings-field-head");
  head.appendChild(el("label", null, f.label));
  if (f.restart) head.appendChild(el("span", "settings-badge restart", "restart required"));
  if (f.envLocked) head.appendChild(el("span", "settings-badge locked", `set via ${f.envName}`));
  wrap.appendChild(head);
  const input = document.createElement(f.choices ? "select" : "input");
  if (f.choices) for (const c of f.choices) input.add(new Option(c, c));
  else {
    input.type = f.secret ? "password" : f.type === "number" ? "number" : "text";
    input.placeholder = String(f.default ?? "");
    input.autocomplete = "off";
  }
  input.value = f.value ?? "";
  input.disabled = !!f.envLocked;
  input.oninput = () => { settingsDirty[f.key] = input.value; };
  input.onchange = input.oninput;
  wrap.appendChild(input);
  if (f.help) wrap.appendChild(el("p", "hint", f.help));
  return wrap;
}

async function saveSettings() {
  const patch = { ...settingsDirty };
  if (!Object.keys(patch).length) return toast("No changes to save");
  const btn = $("#settingsSave");
  btn.disabled = true;
  try {
    // Figure out before saving which restart-only fields actually changed, so
    // the "restart to apply" nudge only shows up when it's true.
    const restartChanged = settingsFieldsCache.some(
      (f) => f.restart && Object.prototype.hasOwnProperty.call(patch, f.key) && String(patch[f.key]) !== String(f.value ?? "")
    );
    await api("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    toast("Settings saved");
    await renderSettingsForm();
    if (restartChanged) $("#settingsRestartNote").classList.remove("hidden");
  } catch (e) {
    toast("Could not save settings: " + e.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function renderAttachedDevices() {
  const box = $("#settingsAttachedDevices");
  box.innerHTML = "";
  let devices = state.devices;
  if (!devices.length) { try { devices = await api("/api/devices"); } catch { /* show what we have */ } }
  const online = devices.filter((d) => d.state === "device");
  if (!online.length) { box.appendChild(el("div", "hint", "No device attached.")); return; }
  for (const d of online) {
    const row = el("div", "pool-row settings-device-row");
    row.dataset.serial = d.serial;
    const info = el("div", "pool-info");
    info.appendChild(el("div", "pool-name", d.model || d.serial));
    info.appendChild(el("div", "pool-sum",
      `${d.serial}${isWirelessSerial(d.serial) ? " · Wi-Fi" : " · USB"} · Android ${d.androidVersion || "?"}`));
    row.appendChild(info);
    const input = document.createElement("input");
    input.className = "settings-device-name";
    input.placeholder = "name (e.g. Lane 3)";
    input.maxLength = 60;
    input.value = d.name || "";
    row.appendChild(input);
    const save = el("button", "btn small", "Save");
    save.onclick = async () => {
      save.disabled = true;
      try {
        const r = await api("/api/device-name", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ serial: d.serial, name: input.value }),
        });
        await loadDeviceNames();
        await loadDevices();
        toast(r.name ? `Named "${r.name}"` : "Name cleared");
        await renderAttachedDevices();
      } catch (e) {
        toast("Could not save the name: " + e.message, true);
      } finally {
        save.disabled = false;
      }
    };
    row.appendChild(save);
    box.appendChild(row);
  }
}

// ---------- Wiring ----------
// The brand in the top bar doubles as a home button: back to Flows with nothing
// selected, i.e. the welcome page.
function goHome() {
  state.current = null;
  renderEditor();
  renderFlowList();
  switchView("flows"); // clears state.home, so set it after
  state.home = true;
  applyHome();
}

// On the landing page the welcome text gets the whole width — the flow list (and
// its splitter) only appear once you actually go to Flows or open a flow.
function applyHome() {
  $("#view-flows").classList.toggle("home", state.home);
  if (!state.current) renderEditor(); // welcome vs. "pick a flow" depends on state.home
}

function switchView(name) {
  // Any deliberate navigation leaves the landing page behind.
  state.home = false;
  applyHome();
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + name));
  // Now that the run view has a layout, re-clamp the aside: a width restored while it
  // was hidden could be wider than this window allows.
  if (name === "flows") resizers.flows?.();
  if (name === "run") { renderRunFlowList(); resizers.run?.(); }
  if (name === "history") loadHistory();
  if (name === "screens") openScreens();
  if (name === "logs") { openLogs(); resizers.session?.(); }
  if (name === "settings") openSettings();
}

function init() {
  document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => switchView(t.dataset.view)));
  $("#deviceSelect").onchange = (e) => {
    state.activeSerial = e.target.value;
    updateDeviceMeta();
    if (state.logs.streaming) startLogs(); // re-point the live stream at the newly selected device
  };
  $("#brandHome").onclick = goHome;
  $("#flowCopyBtn").onclick = openCopyModal;
  $("#copySave").onclick = saveCopy;
  $("#dupSave").onclick = saveDuplicate;
  $("#dupNote").addEventListener("input", () => {
    if ($("#dupNote").value.trim()) $("#dupNoteErr").classList.add("hidden");
  });
  $("#flowRemoveBtn").onclick = removeSelected;
  $("#flowSelectClear").onclick = () => { state.flowSelection.clear(); renderFlowList(); };
  $("#restartApp").onclick = restartApp;
  $("#newFlow").onclick = newFlow;
  $("#newFolder").onclick = () => openFolderModal(null);
  $("#newScreen").onclick = newScreenEdit;
  $("#addSection").onclick = addSectionPrompt;
  $("#screenSearch").oninput = renderScreensGallery;
  $("#flowSearch").oninput = (e) => { state.flowFilter = e.target.value; renderFlowList(); };
  $("#runSearch").oninput = (e) => { state.runFilter = e.target.value; renderRunFlowList(); };
  $("#poolSave").onclick = savePoolForm;
  $("#folderSave").onclick = saveFolder;
  for (const b of document.querySelectorAll(".run-go")) b.onclick = runSelected;
  $("#stopBtn").onclick = stopRun;
  $("#clearRunBtn").onclick = clearRunOutput;
  $("#jumpLatestBtn").onclick = () => { const out = $("#runOutput"); if (out) out.scrollTop = out.scrollHeight; updateJumpLatestBtn(); };
  $("#runOutput").addEventListener("scroll", updateJumpLatestBtn);
  // Take the initial filter values from the markup so the controls and the state
  // can't drift apart (the HTML is the one place the defaults are declared).
  state.logs.levelFilter = $("#logsLevel").value;
  state.logs.exclude = $("#logsExclude").value;
  $("#logsAutoscroll").checked = state.logs.autoscroll;
  // Restore the last view used, defaulting to the actions timeline. setLogMode
  // early-returns on the current value, so seed the state and apply it directly.
  try {
    const saved = localStorage.getItem(LOG_MODE_KEY);
    if (saved && ["actions", "app", "full"].includes(saved)) state.logs.mode = saved;
  } catch { /* private mode — the default is fine */ }
  if (state.logs.mode === "full") {
    rawFilterStash = { level: state.logs.levelFilter, exclude: state.logs.exclude }; // markup defaults
    state.logs.levelFilter = "all";
    state.logs.exclude = "";
  }
  applyLogMode();
  document.querySelectorAll("#logsModes .mode-btn").forEach((b) =>
    (b.onclick = () => setLogMode(b.dataset.mode)));

  try { if (localStorage.getItem(LOG_ADV_KEY)) setLogsAdvanced(true); } catch { /* default: folded */ }
  $("#logsAdvToggle").onclick = () => setLogsAdvanced($("#logsAdv").classList.contains("hidden"));
  $("#logsToggle").onclick = toggleLogs;
  $("#logsClear").onclick = clearLogs;
  $("#logsPkgCurrent").onclick = useForegroundPackage;
  $("#sessionToggle").onclick = () => {
    const hidden = $("#sessionPanel").classList.toggle("hidden");
    $("#logsResizer").classList.toggle("hidden", hidden); // no splitter without a panel to size
    if (!hidden) resizers.session?.();
  };
  setupResizers();
  $("#sessionFetchAll").onclick = fetchAllTruncated;
  $("#deviceReloadConfig").onclick = reloadDeviceConfig;
  $("#logsLoadBuffer").onclick = loadBuffer;
  // Changing the package (Enter or blur) re-points a running stream; the filter
  // is applied server-side, so it takes effect on restart of the logcat process.
  $("#logsPackage").onchange = () => { if (state.logs.streaming) startLogs(); };
  $("#logsLevel").onchange = (e) => { state.logs.levelFilter = e.target.value; renderLogsFull(); };
  $("#logsFilter").oninput = (e) => { state.logs.textFilter = e.target.value; renderLogsFull(); };
  // Exclusion applies to lines arriving from here on (already-dropped lines are gone).
  $("#logsExclude").onchange = (e) => { state.logs.exclude = e.target.value; };
  // Each pane searches independently; both highlight in place rather than hiding.
  searchLogs.wire();
  searchSession.wire();
  $("#logsAutoscroll").onchange = (e) => { state.logs.autoscroll = e.target.checked; };
  $("#logsMiniWatch").onchange = (e) => { if (state.logs.streaming) setMiniWatch(e.target.checked); };
  $("#screenshotBtn").onclick = captureScreens;
  // Device naming lives in the Settings tab now (one place instead of a
  // topbar popup) — this button just takes you there. Wireless pairing has
  // no topbar shortcut anymore; it's Settings-tab-only (see openSettings()).
  $("#renameDevice").onclick = () => {
    if (!state.activeSerial) return toast("Connect a device first", true);
    settingsFocusSerial = state.activeSerial;
    switchView("settings");
  };
  $("#wirelessPair").onclick = wirelessPair;
  $("#wirelessConnect").onclick = () => wirelessConnect();
  $("#wirelessScan").onclick = wirelessScan;
  $("#settingsSave").onclick = saveSettings;
  $("#settingsRestartBtn").onclick = restartApp;
  $("#histByTest").onclick = () => { state.historyByTest = !state.historyByTest; renderHistory(); };
  $("#refreshHistory").onclick = loadHistory;
  $("#exportHistory").onclick = exportHistory;
  $("#clearHistory").onclick = clearHistory;
  $("#stepSave").onclick = saveStep;
  $("#inspectRefresh").onclick = async () => { await refreshShot(); await loadElements(); };
  $("#inspectSave").onclick = inspectSave;
  $("#screenImg").onclick = screenClick;
  $("#lightbox").onclick = closeLightbox;
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#lightbox").classList.contains("hidden")) closeLightbox(); });
  document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = (e) => e.target.closest(".modal").classList.add("hidden")));
  // "Rerun failed" exists in two places at once (the inline summary card and its
  // clone in the modal), so it is handled here by delegation rather than wired per card.
  document.addEventListener("click", (e) => {
    const b = e.target.closest(".rerun-failed");
    if (!b || b.disabled) return;
    const ids = b.dataset.flows.split(",").filter(Boolean);
    const missing = ids.filter((id) => !state.flows.some((f) => f.id === id));
    if (missing.length === ids.length) return toast("Those flows no longer exist", true);
    state.runFlowSelection = new Set(ids);
    $("#runRepeat").value = 1; // one go at the failures, whatever the original repeat was
    $("#summaryModal").classList.add("hidden");
    switchView("run"); // re-renders the flow list, so the new selection shows ticked
    runSelected();
  });

  document.addEventListener("click", (e) => {
    const b = e.target.closest(".rerun-dismiss");
    if (!b) return;
    document.querySelectorAll(".rerun-ask").forEach((x) => x.remove());
  });

  // Land on Flows with nothing selected: the welcome page. Nothing in the markup
  // marks a view active, so without this the main pane starts blank.
  renderEditor();
  switchView("flows");
  state.home = true; // switchView just cleared it — startup *is* the landing page
  applyHome();
  connectWs();
  loadDeviceNames().then(loadDevices);
  loadScreens();
  loadPools();
  loadFlows();
  setInterval(loadDevices, 4000); // live device detection (handles hot-swapping devices)
}
init();

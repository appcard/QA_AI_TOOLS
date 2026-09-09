// Thin wrapper around the `adb` CLI. All device access goes through here.
import { spawn } from "node:child_process";

const ADB = process.env.ADB_PATH || "adb";

/** Run adb and collect stdout/stderr as text. */
export function adbText(args, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ADB, args, { windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`adb ${args.join(" ")} timed out after ${timeout}ms`));
    }, timeout);
    proc.stdout.on("data", (d) => (out += d.toString()));
    proc.stderr.on("data", (d) => (err += d.toString()));
    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });
}

/** Run adb and collect stdout as a raw Buffer (for binary output like screencap). */
export function adbBinary(args, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ADB, args, { windowsHide: true });
    const chunks = [];
    let err = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`adb ${args.join(" ")} timed out after ${timeout}ms`));
    }, timeout);
    proc.stdout.on("data", (d) => chunks.push(d));
    proc.stderr.on("data", (d) => (err += d.toString()));
    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err || `adb exited with ${code}`));
      resolve(Buffer.concat(chunks));
    });
  });
}

const withSerial = (serial, args) => (serial ? ["-s", serial, ...args] : args);

// ---------- Wireless (adb over TCP/IP) ----------
// The terminal runs Android 5–8, which predates Wireless Debugging pairing
// (Android 11+). The classic route is the only one available: while the device
// is still on USB, restart its adbd on a TCP port, then connect to its IP and
// unplug. A serial is then just "<ip>:<port>" and every other call in this file
// works unchanged.
export const DEFAULT_TCPIP_PORT = 5555;

/** True for serials that are network endpoints rather than USB serials. */
export const isWirelessSerial = (serial) => /^[\w.:-]+:\d+$/.test(String(serial || ""));

/** Restart the device's adbd listening on a TCP port. Requires the device to be
 *  reachable now (USB, or an existing wireless link). Drops the USB connection
 *  for a moment — adbd restarts — so callers should connect right after. */
export async function tcpip(serial, port = DEFAULT_TCPIP_PORT) {
  const { stdout, stderr } = await adbText(withSerial(serial, ["tcpip", String(port)]), { timeout: 20000 });
  const out = (stdout + stderr).trim();
  if (/error|cannot|failed/i.test(out)) throw new Error(out || `adb tcpip ${port} failed`);
  return out;
}

/** `adb connect host:port`. adb reports failure on stdout with exit code 0, so
 *  the text is the only signal. Returns the resulting serial. */
export async function connect(host, port = DEFAULT_TCPIP_PORT, { timeout = 12000 } = {}) {
  const target = `${host}:${port}`;
  let out;
  try {
    const { stdout, stderr } = await adbText(["connect", target], { timeout });
    out = (stdout + stderr).trim();
  } catch {
    // Killing a slow `adb connect` does not cancel it: the adb server keeps
    // working on the transport and often has the device moments later. So a
    // timeout is only a failure if the device really isn't attached.
    if (await isAttached(target)) return target;
    throw new Error(`No response from ${target} — the terminal is off, on another network, or not in TCP mode.`);
  }
  if (!/^connected to|already connected/i.test(out)) {
    throw new Error(out || `could not connect to ${target}`);
  }
  return target;
}

/** True once a serial is present and usable ("device", not offline/unauthorized). */
export async function isAttached(serial) {
  try {
    const { stdout } = await adbText(["devices"], { timeout: 8000 });
    return stdout.split(/\r*\n/).some((l) => {
      const [s, state] = l.trim().split(/\s+/);
      return s === serial && state === "device";
    });
  } catch {
    return false;
  }
}

/** Wait for a serial to become usable, polling `adb devices`. */
export async function waitForDevice(serial, { timeout = 15000, interval = 1000 } = {}) {
  const deadline = Date.now() + timeout;
  do {
    if (await isAttached(serial)) return true;
    await new Promise((r) => setTimeout(r, interval));
  } while (Date.now() < deadline);
  return false;
}

/** `adb disconnect <serial>`. Best-effort: a serial that is already gone is fine. */
export async function disconnect(serial) {
  const { stdout, stderr } = await adbText(["disconnect", serial], { timeout: 10000 });
  return (stdout + stderr).trim();
}

/**
 * Every IPv4 address the device holds, as [{ iface, ip }], best candidate first.
 *
 * All of them, not just one: these terminals routinely carry a Wi-Fi address and
 * a VPN tunnel address at once, and which one this PC can actually reach depends
 * on the site's network. adbd listens on all interfaces, so the caller can simply
 * try each in turn. Wi-Fi and Ethernet lead because they are the usual answer.
 *
 * Reads `ip addr` (present from Android 5 on), then the DHCP system properties,
 * then `ifconfig` — the older terminals ship a different mix of these.
 */
export async function deviceIps(serial) {
  const found = new Map(); // ip -> iface (first wins)
  const good = (ip) => ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !/^(127\.|169\.254\.)/.test(ip);
  const add = (ip, iface) => { if (good(ip) && !found.has(ip)) found.set(ip, iface || "?"); };

  // 1) ip -f inet addr  ->  "inet 192.168.1.42/24 ... wlan0"
  try {
    const { stdout } = await adbText(withSerial(serial, ["shell", "ip", "-f", "inet", "addr"]), { timeout: 10000 });
    for (const line of stdout.split(/\r*\n/)) {
      const m = line.match(/inet\s+(\d+\.\d+\.\d+\.\d+)\S*(?:.*\s(\S+))?$/);
      if (m) add(m[1], (m[2] || "").trim());
    }
  } catch { /* try the next strategy */ }

  // 2) DHCP props (set by the framework on both Wi-Fi and Ethernet).
  for (const iface of ["wlan0", "eth0"]) {
    try {
      const { stdout } = await adbText(withSerial(serial, ["shell", "getprop", `dhcp.${iface}.ipaddress`]), { timeout: 8000 });
      add(stdout.trim(), iface);
    } catch { /* keep going */ }
  }

  // 3) ifconfig (toolbox on the oldest units).
  if (!found.size) {
    try {
      const { stdout } = await adbText(withSerial(serial, ["shell", "ifconfig"]), { timeout: 10000 });
      for (const m of stdout.matchAll(/inet\s+addr:?\s*(\d+\.\d+\.\d+\.\d+)/gi)) add(m[1], "");
    } catch { /* fall through */ }
  }

  const rank = (iface) => (/^wlan/.test(iface) ? 0 : /^eth/.test(iface) ? 1 : 2); // tun/rmnet last
  return [...found].map(([ip, iface]) => ({ ip, iface })).sort((a, b) => rank(a.iface) - rank(b.iface));
}

/** The single best guess at the device's address (see deviceIps). */
export async function deviceIp(serial) {
  const [first] = await deviceIps(serial);
  return first ? first.ip : null;
}

/**
 * Ask the device to keep listening on TCP after a reboot by persisting the adbd
 * port property. Only possible on a rooted/eng build, so this is advisory: it
 * reports whether the property stuck, and never throws.
 */
export async function persistTcpipPort(serial, port = DEFAULT_TCPIP_PORT) {
  try {
    await adbText(withSerial(serial, ["shell", "setprop", "persist.adb.tcp.port", String(port)]), { timeout: 8000 });
    const { stdout } = await adbText(withSerial(serial, ["shell", "getprop", "persist.adb.tcp.port"]), { timeout: 8000 });
    return stdout.trim() === String(port);
  } catch {
    return false;
  }
}

/** List attached devices with model + Android version. */
export async function listDevices() {
  const { stdout } = await adbText(["devices", "-l"]);
  const lines = stdout.split(/\r?\n/).slice(1).filter((l) => l.trim());
  const devices = [];
  for (const line of lines) {
    const m = line.match(/^(\S+)\s+(\S+)(.*)$/);
    if (!m) continue;
    const serial = m[1];
    const state = m[2];
    const dev = { serial, state, model: null, androidVersion: null, sdk: null, deviceId: null };
    if (state === "device") {
      // Enrich with props; ignore failures so a flaky device doesn't break the list.
      try {
        const props = await getProps(serial, [
          "ro.product.model",
          "ro.build.version.release",
          "ro.build.version.sdk",
          "ro.serialno",
        ]);
        dev.model = props["ro.product.model"] || null;
        dev.androidVersion = props["ro.build.version.release"] || null;
        dev.sdk = props["ro.build.version.sdk"] || null;
        // The hardware serial identifies the unit itself, unlike the adb serial,
        // which is the USB serial on a cable and an IP:port over Wi-Fi. Anything
        // remembered per-device (a name) hangs off this so it survives both the
        // switch to wireless and a DHCP address change.
        dev.deviceId = props["ro.serialno"] || null;
      } catch {
        /* leave nulls */
      }
    }
    if (!dev.deviceId) dev.deviceId = isWirelessSerial(serial) ? null : serial;
      rememberDeviceKey(serial, dev.deviceId || serial);
    devices.push(dev);
  }
  return devices;
}

async function getProps(serial, keys) {
  const result = {};
  for (const key of keys) {
    const { stdout } = await adbText(withSerial(serial, ["shell", "getprop", key]));
    result[key] = stdout.trim();
  }
  return result;
}

/** Just the OS version string (e.g. "12", "5.1") for one device — a single
 * getprop call, cheaper than listDevices() when the caller already has the serial. */
export async function androidVersion(serial) {
  const props = await getProps(serial, ["ro.build.version.release"]);
  return props["ro.build.version.release"] || null;
}

/** PNG screenshot as a Buffer. */
export function screencap(serial) {
  return adbBinary(withSerial(serial, ["exec-out", "screencap", "-p"]));
}

/**
 * Dump the current UI hierarchy XML, one dump at a time.
 *
 * `uiautomator dump` registers a singleton UiAutomation service, so two dumps
 * that overlap kill the second with "UiAutomationService ... already registered"
 * — and this server dumps from several places at once (element picker, mini-screen
 * snapshot, a running flow). Queueing them is the whole fix.
 *
 * Queues are keyed by *physical* device id (ro.serialno) when known, so a unit
 * that is attached both over USB and Wi-Fi (two adb serials, one UiAutomation)
 * still serializes correctly — while two different terminals can dump in parallel.
 */
const dumpQueues = new Map(); // deviceKey -> Promise
const serialToDeviceKey = new Map(); // adb serial -> physical key

/** Remember the hardware id for an adb serial (called from listDevices). */
export function rememberDeviceKey(serial, deviceId) {
  if (!serial) return;
  const key = deviceId || serial;
  serialToDeviceKey.set(serial, key);
}

function dumpKey(serial) {
  return serialToDeviceKey.get(serial) || serial || "_default";
}

export function uiDumpXml(serial) {
  const key = dumpKey(serial);
  const prev = dumpQueues.get(key) || Promise.resolve();
  const run = prev.then(() => dumpOnce(serial), () => dumpOnce(serial));
  dumpQueues.set(key, run.catch(() => {})); // a failed dump must not poison the queue
  return run;
}

/** Retries once (dumps can transiently fail). */
async function dumpOnce(serial) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const dump = await adbText(withSerial(serial, ["shell", "uiautomator", "dump", "/sdcard/window_dump.xml"]));
    if (/dumped to/i.test(dump.stdout) || /dumped to/i.test(dump.stderr)) {
      const { stdout } = await adbText(withSerial(serial, ["exec-out", "cat", "/sdcard/window_dump.xml"]));
      if (stdout.includes("<hierarchy")) return stdout;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("Could not obtain UI hierarchy (screen may be secure or busy).");
}

export function inputTap(serial, x, y) {
  return adbText(withSerial(serial, ["shell", "input", "tap", String(Math.round(x)), String(Math.round(y))]));
}

export function inputText(serial, text) {
  // adb input text uses %s for spaces and cannot handle some chars directly.
  const escaped = String(text).replace(/ /g, "%s");
  return adbText(withSerial(serial, ["shell", "input", "text", escaped]));
}

export function inputSwipe(serial, x1, y1, x2, y2, ms = 300) {
  return adbText(
    withSerial(serial, ["shell", "input", "swipe", ...[x1, y1, x2, y2].map((n) => String(Math.round(n))), String(ms)])
  );
}

export function inputKeyevent(serial, keycode) {
  return adbText(withSerial(serial, ["shell", "input", "keyevent", String(keycode)]));
}

/** Launch an app by package name via the monkey launcher intent. */
export function launchApp(serial, appId) {
  return adbText(withSerial(serial, ["shell", "monkey", "-p", appId, "-c", "android.intent.category.LAUNCHER", "1"]));
}

export function forceStop(serial, appId) {
  return adbText(withSerial(serial, ["shell", "am", "force-stop", appId]));
}

/**
 * Wipe an app's storage and cache (and stop it in the process) — `pm clear`.
 *
 * For the terminal app this is the only reliable way to reset its JBrain link: the
 * MQTT client keeps file-backed state in app storage, and a plain force-stop leaves
 * it in place, after which the reconnect hangs forever. The app re-provisions itself
 * from the server on the next start (device id, lane and config are server-side), so
 * clearing costs a slower cold start, not the terminal's registration.
 */
export async function clearAppData(serial, appId) {
  const { stdout, stderr } = await adbText(withSerial(serial, ["shell", "pm", "clear", appId]));
  // `pm clear` answers "Success"/"Failed" on stdout with exit code 0 either way, so the
  // text is the only signal — and a silent failure here would leave the app stopped.
  if (!/success/i.test(stdout)) {
    throw new Error(`pm clear ${appId} failed: ${(stdout + stderr).trim() || "no output"}`);
  }
  return stdout;
}

/**
 * Show a message on the device. The terminal app runs fullscreen/immersive, so
 * toasts and heads-up notification banners are suppressed — the only reliably
 * visible surface is the notification shade. So we post a notification and open
 * the shade. The whole `cmd notification post` command is sent as one shell
 * string so the remote shell parses the quotes and the title/text (which contain
 * spaces) survive intact. Best-effort: never throws.
 */
export async function showMessage(serial, title, text, { expand = true } = {}) {
  const clean = (s) => String(s).replace(/[\r\n]+/g, " ").replace(/'/g, ""); // strip quotes/newlines (also avoids shell-injection)
  const t = clean(title);
  const b = clean(text);
  try {
    await adbText(withSerial(serial, ["shell", `cmd notification post -S bigtext -t '${t}' ntr_result '${b}'`]));
    if (expand) await adbText(withSerial(serial, ["shell", "cmd", "statusbar", "expand-notifications"]));
  } catch {
    /* non-fatal — a missing message must never fail a run */
  }
}

/** Map the device's localhost:<port> to the host's same port, so the terminal's
 *  browser can reach this server over the USB/adb link. Idempotent. */
export function reverse(serial, port) {
  return adbText(withSerial(serial, ["reverse", `tcp:${port}`, `tcp:${port}`]));
}

/** On a fresh device Chrome blocks on its first-run experience and swallows VIEW
 *  intents. These command-line flags (honored via the debug prop) skip it so a
 *  URL opens straight to the page. Best-effort; safe to call repeatedly. */
export async function enableChromeNoFirstRun(serial) {
  await adbText(withSerial(serial, ["shell", "echo 'chrome --disable-fre --no-first-run --no-default-browser-check' > /data/local/tmp/chrome-command-line"]));
  await adbText(withSerial(serial, ["shell", "setprop", "debug.chrome.command_line_on_non_rooted", "1"]));
}

/** Open a URL in Chrome (its main activity, so the intent isn't routed through
 *  the first-run dispatcher). Chrome permits cleartext http to localhost, which
 *  the system WebView/HTMLViewer does not. */
export function openInChrome(serial, url) {
  return adbText(withSerial(serial, ["shell", "am", "start", "-n", "com.android.chrome/com.google.android.apps.chrome.Main", "-a", "android.intent.action.VIEW", "-d", url]));
}

/** Collapse the notification shade (e.g. before a run starts tapping). Best-effort. */
export async function collapseStatusBar(serial) {
  try {
    await adbText(withSerial(serial, ["shell", "cmd", "statusbar", "collapse"]));
  } catch {
    /* ignore */
  }
}

/**
 * PIDs belonging to a package (an app can run several processes: "pkg:remote").
 * Returns [] when the app isn't running. `logcat --pid` only exists on Android 7+,
 * so callers filter by pid themselves to stay compatible with Android 5.
 */
export async function pidsForPackage(serial, pkg) {
  const collect = (stdout) => {
    const pids = [];
    for (const line of stdout.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 2 || !/^\d+$/.test(cols[1])) continue;
      const name = cols[cols.length - 1]; // process name is the last column in every ps variant
      if (name === pkg || name.startsWith(pkg + ":")) pids.push(cols[1]);
    }
    return pids;
  };
  // pidof is cheapest (toybox, Android 6+); ps -A is needed on Android 8+ where a
  // bare `ps` only lists the shell's own processes; plain ps covers Android 5.
  try {
    const { stdout } = await adbText(withSerial(serial, ["shell", "pidof", pkg]), { timeout: 8000 });
    const pids = stdout.trim().split(/\s+/).filter((s) => /^\d+$/.test(s));
    if (pids.length) return pids;
  } catch { /* fall through */ }
  for (const args of [["shell", "ps", "-A"], ["shell", "ps"]]) {
    try {
      const { stdout } = await adbText(withSerial(serial, args), { timeout: 10000 });
      const pids = collect(stdout);
      if (pids.length) return pids;
    } catch { /* try the next variant */ }
  }
  return [];
}

/** Spawn a live `adb logcat` for a device and return the child process so the
 *  caller controls its lifecycle (kill it to stop streaming). threadtime format
 *  so each line carries a timestamp, pid/tid, level and tag — parseable for
 *  level-based coloring/filtering in the UI. */
export function spawnLogcat(serial, extraArgs = []) {
  return spawn(ADB, withSerial(serial, ["logcat", "-v", "threadtime", ...extraArgs]), { windowsHide: true });
}

/** Dump whatever is currently in the log ring buffer and exit (no streaming).
 *  Lets the UI backfill from history instead of only seeing lines that arrive
 *  after Start. Best-effort — returns "" on failure. */
export async function dumpLogcat(serial, { timeout = 20000 } = {}) {
  try {
    const { stdout } = await adbText(withSerial(serial, ["logcat", "-d", "-v", "threadtime"]), { timeout });
    return stdout;
  } catch {
    return "";
  }
}

/** Clear the logcat ring buffer. Call before a run so a later dump only contains
 *  lines produced during the run. Best-effort — never throws. */
export async function clearLogcat(serial) {
  try {
    await adbText(withSerial(serial, ["logcat", "-c"]), { timeout: 8000 });
  } catch {
    /* ignore — a failed clear just means the dump may include older lines */
  }
}

/** Dump error-level logcat lines (priority E and fatal F) and exit. Parses the
 *  threadtime format into {level, tag, message, pid}; unparseable continuation
 *  lines (e.g. stack-trace frames) are skipped. Best-effort — returns [] on failure. */
export async function logcatErrors(serial, { timeout = 15000 } = {}) {
  let stdout = "";
  try {
    ({ stdout } = await adbText(withSerial(serial, ["logcat", "-d", "-v", "threadtime", "*:E"]), { timeout }));
  } catch {
    return [];
  }
  const errors = [];
  // \r* not \r?: adb on Windows emits "\r\r\n", and a leftover \r makes the
  // trailing "(.*)$" below fail on every line (silently yielding no errors).
  for (const line of stdout.split(/\r*\n/)) {
    // MM-DD HH:MM:SS.mmm  PID  TID L TAG: message
    const m = line.match(/^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+([EF])\s+(.*?)\s*:\s?(.*)$/);
    if (!m) continue;
    errors.push({ pid: m[1], level: m[2], tag: m[3].trim(), message: m[4] });
  }
  return errors;
}

/** Package name of the app currently in the foreground (best-effort, null if unknown). */
export async function currentPackage(serial) {
  const { stdout } = await adbText(withSerial(serial, ["shell", "dumpsys", "window"]));
  // mCurrentFocus=Window{<hash> u0 <package>/<activity>} — but the activity half is
  // absent for some windows the terminal app shows (e.g. its full-screen enrollment
  // dialogs print just "u0 com.appcard.androidterminal"). Requiring the slash there
  // reported "unknown package", which silently skipped the end-of-run session reset
  // and left the app parked mid-enrollment for the next run.
  const m = stdout.match(/mCurrentFocus=Window\{[^ ]+ [^ ]+ ([\w][\w.]*[\w])/);
  return m ? m[1] : null;
}

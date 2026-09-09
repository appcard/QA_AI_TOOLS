// The web Driver: drives a real Chrome (Playwright's bundled Chromium) through
// the same surface the flow engine already uses for the NTR terminal (see
// driver.js). The engine never learns it's talking to a browser — DOM elements
// are mapped into the exact node shape ui-tree.js produces, and taps/typing go
// through the mouse/keyboard, so tapText / tapId / waitForScreen / assertVisible
// all work unchanged against web pages.
//
// For a web flow the "app" is a URL: launch(url) navigates the page there, and
// forceStop is a no-op (a page has nothing to hard-stop).
import { chromium } from "playwright";

// Android keycodes (engine.js maps key names -> these numbers) translated to the
// web equivalents. Home/menu have no browser meaning and are ignored.
const WEB_KEYS = {
  66: "Enter",
  61: "Tab",
  67: "Backspace",
  4: "__back__", // Android BACK -> browser history back
};

// Runs inside the page. Collects visible elements into the {text, resourceId,
// contentDesc, className, clickable, enabled, bounds, center} shape the engine's
// finder (findNode/nodeExists) expects. Coordinates are CSS pixels relative to
// the viewport, which is exactly what page.mouse.click() consumes and what
// page.screenshot() captures at deviceScaleFactor 1 — so element centers, taps,
// and the inspector overlay all share one coordinate space.
const DUMP_FN = () => {
  const INTERACTIVE = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"]);
  const out = [];
  for (const el of document.querySelectorAll("*")) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
    // Skip elements entirely outside the viewport (can't be tapped where they are).
    if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight || rect.left > window.innerWidth) continue;

    const tag = el.tagName;
    const role = el.getAttribute("role") || "";
    const clickable =
      INTERACTIVE.has(tag) || role === "button" || role === "link" || el.hasAttribute("onclick") || style.cursor === "pointer";

    // Direct text only (not descendants) so a big container doesn't absorb every
    // label on the page. Inputs report their value or placeholder as "text".
    let directText = "";
    for (const n of el.childNodes) if (n.nodeType === 3) directText += n.textContent;
    directText = directText.replace(/\s+/g, " ").trim();
    let text = directText;
    if (tag === "INPUT" || tag === "TEXTAREA") text = el.value || el.getAttribute("placeholder") || "";
    else if (tag === "BUTTON" || tag === "A") text = (el.innerText || directText).replace(/\s+/g, " ").trim();

    const contentDesc =
      el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("name") || el.getAttribute("placeholder") || "";
    const resourceId = el.id || "";

    // Keep only elements a flow could target or assert on.
    if (!text && !resourceId && !contentDesc && !clickable) continue;

    const x1 = Math.round(rect.left), y1 = Math.round(rect.top), x2 = Math.round(rect.right), y2 = Math.round(rect.bottom);
    out.push({
      text,
      resourceId,
      contentDesc,
      className: typeof el.className === "string" ? el.className : tag.toLowerCase(),
      clickable,
      enabled: !el.disabled,
      bounds: { x1, y1, x2, y2 },
      center: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) },
    });
  }
  return out;
};

/**
 * Build a web driver.
 * @param {object} [opts]
 * @param {boolean} [opts.headless=false]  run Chrome without a visible window
 * @param {{width:number,height:number}} [opts.viewport]
 */
export function createWebDriver({ headless = false, viewport = { width: 1366, height: 900 } } = {}) {
  let browser = null;
  let context = null;
  let page = null;
  const errors = []; // console errors + uncaught page errors during the run

  const requirePage = () => {
    if (!page) throw new Error("web driver not started — beginRun() must run first");
    return page;
  };

  return {
    target: "web",

    // --- run lifecycle ---
    // Launch the browser and open a page. This is where the visible Chrome window
    // appears (headed). Console errors and uncaught page errors are captured for
    // the end-of-run diagnostics, mirroring the NTR driver's logcat collection.
    async beginRun() {
      browser = await chromium.launch({ headless });
      context = await browser.newContext({ viewport, deviceScaleFactor: 1, ignoreHTTPSErrors: true });
      page = await context.newPage();
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push({ level: "E", tag: "console", message: msg.text() });
      });
      page.on("pageerror", (err) => errors.push({ level: "E", tag: "pageerror", message: String(err && err.message || err) }));
    },

    // Close the browser at run end so headed Chrome doesn't leak between runs.
    async endRun() {
      try { await browser?.close(); } catch { /* ignore */ }
      browser = context = page = null;
    },

    // --- element model ---
    async dumpTree() {
      return requirePage().evaluate(DUMP_FN);
    },
    screenshot() {
      return requirePage().screenshot({ type: "png" });
    },

    // --- actions ---
    async tap(x, y) {
      await requirePage().mouse.click(x, y);
    },
    async inputText(text) {
      await requirePage().keyboard.type(String(text ?? ""));
    },
    async pressKey(code) {
      const p = requirePage();
      const key = WEB_KEYS[code];
      if (key === "__back__") return void (await p.goBack().catch(() => {}));
      if (!key) return; // unmapped (home/menu) -> ignore
      await p.keyboard.press(key);
    },
    async swipe(x1, y1, x2, y2 /*, ms */) {
      const p = requirePage();
      await p.mouse.move(x1, y1);
      await p.mouse.down();
      await p.mouse.move(x2, y2, { steps: 12 });
      await p.mouse.up();
    },

    // --- app lifecycle (a web "app" is a URL) ---
    async launch(appId) {
      if (!appId) throw new Error("web launch requires a URL (set the flow's appId to the target URL)");
      await requirePage().goto(appId, { waitUntil: "domcontentloaded", timeout: 45000 });
    },
    async forceStop() {
      // A page has nothing to force-stop; navigation/reset is handled by launch.
    },
    currentContext() {
      try { return page ? page.url() : null; } catch { return null; }
    },

    // --- reporting (best-effort) ---
    collectErrors() {
      return errors.slice();
    },
    async notify() {
      // No OS notification surface for a browser run.
    },
  };
}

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
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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


// Where Chrome is installed, per OS. First existing path wins.
function chromeCandidates() {
  if (process.platform === "darwin") {
    const app = path.join("Google Chrome.app", "Contents", "MacOS", "Google Chrome");
    return ["/Applications", path.join(os.homedir(), "Applications")].map((base) => path.join(base, app));
  }
  if (process.platform === "win32") {
    return [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
      .filter(Boolean)
      .map((base) => path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
  }
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"];
}

// The automation profile folder when WEB_CHROME_USER_DATA_DIR is blank. It must
// not be Chrome's normal profile folder (Chrome 136+ refuses remote debugging
// there), so it sits beside it.
export function defaultChromeProfileDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome-DebugProfile");
  }
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "DebugProfile");
  }
  return path.join(os.homedir(), ".config", "google-chrome-debug-profile");
}

// Start Chrome with remote debugging on the port `cdpUrl` points at, using the
// automation profile (WEB_CHROME_USER_DATA_DIR, default defaultChromeProfileDir()
// — Chrome 136+ refuses remote debugging on the normal profile folder, so it has
// to be a separate one). Detached, so it outlives the run and later runs just
// attach. Resolves once the endpoint answers.
async function startChrome(cdpUrl) {
  const exe = process.env.WEB_CHROME_PATH || chromeCandidates().find((p) => fs.existsSync(p));
  if (!exe) throw new Error("Chrome not found — set WEB_CHROME_PATH to the Chrome executable");
  const userDataDir = (process.env.WEB_CHROME_USER_DATA_DIR || "").trim() || defaultChromeProfileDir();
  const port = new URL(cdpUrl).port || "9222";
  spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`], {
    detached: true,
    stdio: "ignore",
  }).unref();
  const version = new URL("/json/version", cdpUrl).href;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      if ((await fetch(version)).ok) return;
    } catch { /* not up yet */ }
  }
  throw new Error(`Chrome didn't come up on ${cdpUrl} — try starting tools/start-chrome-debug.command (macOS) or .cmd (Windows) by hand`);
}


// Answer WebAuthn from a CDP virtual authenticator holding a credential enrolled
// earlier by tools/enroll-passkey.mjs. Without this a passkey login can't be
// automated at all: the chooser is a Windows dialog whose contents aren't exposed
// to UI Automation, and Chrome rejects the passkey-only request outright while
// remote debugging is on. With it, Chrome answers from CDP and shows no dialog.
// No credential file -> do nothing, and real passkey prompts behave as before.
async function attachVirtualPasskey(context, page) {
  const file = (process.env.WEB_VIRTUAL_PASSKEY || "").trim();
  if (!file || !fs.existsSync(file)) return;
  const cred = JSON.parse(fs.readFileSync(file, "utf8"));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await cdp.send("WebAuthn.addCredential", {
    authenticatorId,
    credential: {
      credentialId: cred.credentialId,
      isResidentCredential: cred.isResidentCredential !== false,
      rpId: cred.rpId,
      privateKey: cred.privateKey,
      userHandle: cred.userHandle,
      signCount: cred.signCount || 0,
    },
  });
}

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
  let ownsBrowser = true; // false when attached to the user's own Chrome over CDP
  const ourPages = []; // every tab this run opened, so none is left behind

  // A link or button that opens a new tab would otherwise strand the driver on
  // the old one — every later step would look at a page the app has moved on
  // from. Follow the tab the app opened, and keep following from there.
  const follow = (p) => {
    ourPages.push(p);
    p.on("popup", async (popup) => {
      page = popup;
      try { await popup.waitForLoadState("domcontentloaded", { timeout: 30000 }); } catch { /* keep it anyway */ }
      try { await popup.setViewportSize(viewport); } catch { /* attached tabs may refuse */ }
      follow(popup);
    });
  };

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
      const ctxOpts = { viewport, deviceScaleFactor: 1, ignoreHTTPSErrors: true };
      // With WEB_CHROME_CDP set, don't drive a throwaway browser — attach to a
      // real Chrome over the DevTools protocol and run the flow in a new tab of
      // it. That's the only way to get the profile's extensions: Playwright's
      // own launch disables them, so a passkey login (1Password) needs this
      // path. If nothing is listening on that port yet, start Chrome ourselves
      // on the automation profile and wait for it — the browser then stays open
      // between runs, which is what makes the next run instant.
      const cdp = (process.env.WEB_CHROME_CDP || "").trim();
      if (cdp) {
        browser = await chromium.connectOverCDP(cdp).catch(() => null);
        if (!browser) {
          await startChrome(cdp);
          browser = await chromium.connectOverCDP(cdp).catch((e) => {
            throw new Error(`Couldn't attach to Chrome at ${cdp} after starting it: ${e.message}`);
          });
        }
        context = browser.contexts()[0] || (await browser.newContext(ctxOpts));
        page = await context.newPage();
        // A tab of someone's own Chrome inherits that window's size, so the same
        // flow would see a different layout every run (a narrower window hides
        // the app's side nav). Pin it to the driver's viewport so runs and their
        // screenshots are comparable.
        await page.setViewportSize(viewport).catch(() => {});
        ownsBrowser = false; // a browser of the user's — close our tabs, not their Chrome
        await attachVirtualPasskey(context, page);
        follow(page);
      } else {
        browser = await chromium.launch({ headless });
        context = await browser.newContext(ctxOpts);
        page = await context.newPage();
      }
    },

    // Close the browser at run end so headed Chrome doesn't leak between runs.
    async endRun() {
      // Attached to the user's own Chrome: close only the tab we opened.
      // Otherwise tear the browser down (persistent-context runs have no
      // `browser` handle, so close the context instead).
      try {
        if (!ownsBrowser) for (const p of ourPages) await p.close().catch(() => {});
        else await (browser ?? context)?.close();
      } catch { /* ignore */ }
      ownsBrowser = true;
      ourPages.length = 0;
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
  };
}

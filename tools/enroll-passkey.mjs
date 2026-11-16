// One-time enrollment: register a CDP *virtual* passkey with Teleport, so web
// flows can sign in unattended.
//
//   node tools/enroll-passkey.mjs
//
// Why this exists: Chrome's passkey chooser is a Windows dialog that no browser
// automation can click (its contents aren't even exposed to UI Automation), and
// Chrome refuses the passkey-only login outright while remote debugging is on.
// A virtual authenticator sidesteps both - Chrome answers WebAuthn from CDP and
// never shows a dialog. But the credential has to be registered with Teleport
// once, and Teleport requires a real MFA check before adding a device. So this
// script is interactive exactly twice:
//
//   1. sign in            -> you pick your real passkey
//   2. VERIFY MY IDENTITY -> you pick it again
//
// Only then is the virtual authenticator switched on, so those two checks still
// go to your real key. The resulting credential is written to
// secrets/teleport-passkey.json and replayed by server/web-driver.js on later runs.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = path.join(import.meta.dirname, "..");
const OUT = path.join(ROOT, "secrets", "teleport-passkey.json");
const CDP = process.env.WEB_CHROME_CDP || "http://127.0.0.1:9222";
const BASE = process.env.POSNET_URL || "https://pos-net.prep-appcard.com";
const USER = process.env.POSNET_USER;
const PASS = process.env.POSNET_PASS;
const MANUAL_MS = 300000; // you have 5 minutes for each passkey prompt

const log = (m) => console.log(m);
const shows = (p, text) => p.locator("button", { hasText: text }).first();

const browser = await chromium.connectOverCDP(CDP);
const ctx = browser.contexts()[0];
const page = await ctx.newPage();
await page.setViewportSize({ width: 1366, height: 900 });
await page.bringToFront();

// --- 1. make sure we're signed in -------------------------------------------
await page.goto(`${BASE}/web/account`);
await page.waitForTimeout(3000);
if (page.url().includes("/web/login")) {
  if (!USER || !PASS) throw new Error("set POSNET_USER / POSNET_PASS");
  await page.getByPlaceholder("Username", { exact: true }).fill(USER);
  await page.getByPlaceholder("Password", { exact: true }).fill(PASS);
  await shows(page, "SIGN IN").click();
  log("Signing in - PICK YOUR PASSKEY in the Chrome window (5 min)...");
  await page.waitForURL((u) => !u.href.includes("/web/login"), { timeout: MANUAL_MS });
  await page.goto(`${BASE}/web/account`);
  await page.waitForTimeout(3000);
}
log("signed in: " + page.url());

// --- 2. open the add-passkey dialog and re-verify with the real key ----------
await shows(page, "Add a Passkey").click();
await shows(page, "VERIFY MY IDENTITY").waitFor({ timeout: 30000 });
await shows(page, "VERIFY MY IDENTITY").click();
log("PICK YOUR PASSKEY again to verify your identity (5 min)...");
await shows(page, "CREATE A PASSKEY").waitFor({ timeout: MANUAL_MS });
log("identity verified");

// --- 3. from here on, WebAuthn is answered by the virtual authenticator ------
const cdp = await ctx.newCDPSession(page);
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
log("virtual authenticator attached: " + authenticatorId);

await shows(page, "CREATE A PASSKEY").click();
await page.getByPlaceholder("ex. my-macbookpro").waitFor({ timeout: 30000 });
await page.getByPlaceholder("ex. my-macbookpro").fill(process.env.PASSKEY_NAME || "ntr-automation");
await shows(page, "SAVE THE PASSKEY").click();
await page.waitForTimeout(4000);

// --- 4. save the credential for later runs ----------------------------------
const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
const cred = credentials.find((c) => c.rpId === new URL(BASE).hostname) || credentials[0];
if (!cred) throw new Error("no credential was created - did SAVE THE PASSKEY fail?");

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT + ".tmp", JSON.stringify(cred, null, 2));
fs.renameSync(OUT + ".tmp", OUT);
log("saved " + path.relative(ROOT, OUT) + " (rpId " + cred.rpId + ", resident " + cred.isResidentCredential + ")");

const names = await page.evaluate(() => [...document.querySelectorAll("td")].map((t) => t.innerText.trim()));
log("devices on the account now: " + names.join(" | "));
await page.close();
process.exit(0);

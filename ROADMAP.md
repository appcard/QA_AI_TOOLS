# NTR Automation — Roadmap

Living plan after the hardening pass of **2026-09-09** (P0 / P1 / P2).
Update this file when a phase ships or priorities change.

Project path: `C:\NTR\autumation`

Stack: Node ESM, Express, WebSocket, raw ADB engine, Playwright (web), vanilla SPA

---

## Done recently

### P0 — Safety on a machine that drives terminals
- [x] Bind **`127.0.0.1`** by default (`HOST` to override)
- [x] Optional shared secret **`NTR_API_TOKEN`** for `/api` + `/ws` (browser: `?token=` then `localStorage`)
  - ⚠️ review 2026-09-09: only covers `/api` + `/ws`. `/runs` and `/screen-shots` static mounts are **not** gated — see Phase 0.
- [x] **Single-flight per device** — second run on same serial returns HTTP **409**
- [x] **Safe ids** for flows / screens / pools / folders (`server/safe-id.js`) — blocks `../` path tricks
- [x] **`.gitignore`** for `node_modules/`, `runs/`, snapshots, pairing files, fat installers
- [x] Security / ops notes in **README**

### P1 — Reliability for real enroll batches
- [x] **Mutex** on number-pool allocate / save / reset / delete
- [x] Default **`appId`** = `com.appcard.androidterminal` (engine + save + all NTR flow JSON)
- [x] Login flow: fixed `wait 6000` replaced by **`waitForText` "Featured Savings"** (20s)
- [x] **Run retention** — keep last `RUNS_KEEP_MAX` (default **50**); prune on startup + after runs

### P2 — Quality and maintainability (incremental)
- [x] **Flow validation on save** (`server/flow-validate.js`) — unknown step types rejected
- [x] **`npm test`** — ui-tree (mini/main + digit exact-match), pool concurrency, validateFlow
- [x] **Per-physical-device UI dump queue** (`ro.serialno`) — parallel terminals OK; USB+Wi-Fi same unit still serialized
- [x] Login phone no longer hardcoded — **`NTR_LOGIN_PHONE`** env maps to `{{phone}}`

### Phase A (partial) — 2026-09-09
- [x] `git init` + initial commit (sensitive paths gitignored)

### Phase C (partial) — 2026-09-09
- [x] `validateScreen` on save + API 400 details + tests
- [x] UI validation banners + list badges; `POST /api/validate/flow|screen`; validate-on-load warnings

**Explicitly deferred (still valuable, not blocking):** full split of `server/index.js` (~1.5k lines) and `public/app.js` (~4.2k lines) into modules.
### Settings tab — 2026-09-09
- [x] New `server/settings-store.js` — file-backed `settings.json` (gitignored), precedence
      OS env > settings.json > default; "live" fields apply with no restart, "restart" fields
      (host, port, adbPath) apply on next start
- [x] `GET`/`POST /api/settings`, validated (range/type checks, env-locked fields rejected)
- [x] New Settings tab: server/ops knobs form (grouped, per-field help text, restart badges)
- [x] Settings > Devices: attached-device list with inline rename, plus the wireless
      pairing/scan/connect UI — consolidates what were two separate top-bar popups
      (✎ rename, 📶 Wireless) into one panel; the top-bar buttons now just open Settings
- [x] `NTR_API_TOKEN`, `RUNS_KEEP_MAX`, `NTR_RUN_MAX_MS`, `NTR_MAX_STEP_TIMEOUT_MS`,
      `NTR_REPLAY_HOST_SUFFIX`, `NTR_LOGIN_PHONE` all made "live" (read fresh per use instead
      of a module-load-time const) so the Settings tab can change them without a restart


---

## Phase 0 — Security fixes from code review — **done 2026-09-09**

Found doing an independent review of the "hardening pass" claims, then implemented same day.
`npm test` still 9/9 after every change; auth/replay behavior verified live against a running
instance (curl), not just read.

| Item | Fix | Sev |
|------|-----|-----|
| [x] Gate `/runs` and `/screen-shots` static mounts behind the same token check as `/api` | New shared `requireToken` middleware (`server/index.js`), applied to both mounts; verified 401 without/with-wrong token, 200s pass through with the right one | P1 |
| [x] Lock down `/api/http-replay`'s credential forwarding | Added a target-hostname allowlist (`NTR_REPLAY_HOST_SUFFIX`, default `appcard.com`) on top of the existing https-only + GET-only + header-allowlist checks; verified an off-allowlist host gets a 400 before any header is forwarded | P1 |
| [x] Real read-modify-write locking on the shared aggregate files | New `server/mutex.js` (same chained-promise pattern as `number-pools.js`), applied to `screens-store.js` (`_screens.json` + `_screen-sections.json` — every screen save/delete/rename was previously unprotected) and to `flows-store.js`'s folder ops (`_folders.json`) | P2 |
| [x] Run-level watchdog + per-step timeout cap | `executeRun` (`index.js`) now force-requests a stop past `NTR_RUN_MAX_MS` (default 30 min); `engine.js` clamps every step/screen wait to `NTR_MAX_STEP_TIMEOUT_MS` (default 2 min) regardless of what a flow's JSON asks for | P2 |
| [x] Timing-safe token compare | `crypto.timingSafeEqual` via a shared `safeEqual()`, used by the API middleware and the WS `verifyClient` | P2 |
| [x] `.gitattributes` (`* text=auto eol=lf`) | Added at repo root — stops the CRLF-noise diffs seen in `public/index.html` / `server/wireless.js` from recurring | P2 |

**Not done — flag for a human:** per-flow "saves" on `flows-store.js` itself (one JSON file per flow id) still have no optimistic-concurrency guard — two tabs editing the *same* flow will still silently last-write-wins each other. That's a lost-update UX gap, not a corruption risk (single-file writes don't race each other the way a shared aggregate file does), and fixing it well needs a real design call (ETag? "someone else edited this" warning?) rather than a copy-paste lock — left for Phase C.

**Also found, not fixed (pre-existing, unrelated):** `createFolder`/`saveScreen`/`savePoolUnlocked`'s new-id path uses `slug()` to derive an id but never re-validates it against `safe-id.js`'s `SAFE_ID` pattern — a folder/screen/pool name that slugs to something starting with `_` (e.g. `"__test__"` → id `__test__`) can be *created* but then fails `assertSafeId` on delete/rename/move with "invalid id". Cosmetic edge case, not a security issue (the validator is stricter, not weaker), but worth a one-line fix in `slug()` or an extra `assertSafeId` call on creation. Not part of this pass.

**Housekeeping:** a stale `.git/index.lock` (zero bytes, left by an interrupted command during this review's live testing) is sitting in the repo and will block the next `git add`/`commit` with a "file exists" error until removed — delete it once (`.git\index.lock` in Explorer, or `rm .git/index.lock` from a shell) before your next commit.

**Exit criteria:** all met — `/runs`/`/screen-shots` require the same token as `/api`; `/api/http-replay` refuses non-allowlisted hosts; concurrent screen/folder saves no longer silently drop a write; a hung run self-clears within `NTR_RUN_MAX_MS`.

---

## Phase A — Source control and hygiene (next, low risk)

| Item | Why |
|------|-----|
| ~~`git init` + first commit~~ **done 2026-09-09** | History, blame, safe reverts |
| Rename folder `autumation` to `automation` when convenient | Fewer typos in scripts/docs |
| Document "do not commit `runs/` / snapshots" in onboarding | PII / merchant config |
| Optional: relocate `config-snapshots.json` off the repo tree | Sensitive payloads |

**Exit criteria:** clean `git status` after a normal day of runs; no secrets in the index.

---

## Phase B — Module split (maintainability)

Do in thin slices; keep **no build step** for the SPA if possible (native ES modules + `type="module"`).

1. **Server routers** — extract from `index.js`: devices, wireless, flows, runs, logcat, screens
2. **Run manager** — `executeRun`, emit, retention hooks into `server/run-manager.js`
3. **SPA modules** — `public/js/{api,devices,flows,runner,inspector,history,ws}.js` loaded from `index.html`
4. Keep `engine.js` / `adb.js` / `ui-tree.js` as the stable core (already decent boundaries)

**Exit criteria:** `npm test` green; smoke: list devices, edit flow, run one short flow, WS events still live.

---

## Phase C — Authoring and schema

| Item | Why |
|------|-----|
| Extend validation for **screens** + match selectors | Same guardrails as flows |
| Validate on **load** (warn) as well as save | Catch hand-edited JSON early |
| UI: show validation errors inline in the flow editor | Authors do not need the Network tab |
| Birthday day spinner: scroll / wider day range | Today capped about 1-9 in generators |

**Exit criteria:** invalid screen/flow cannot be saved from UI; README lists the rules.

---

## Phase D — Multi-device and flaky-run ops

| Item | Why |
|------|-----|
| Device picker "busy" badge when 409 would fire | Clearer than a toast after click |
| Optional run **queue** per device (enqueue instead of reject) | Lab convenience |
| Flaky dashboard: top failing steps, JBrain-down rate, avg duration | From `runs/*/run.json` |
| Export already has xlsx — add "last 7 days summary" | Managers / QA leads |

**Exit criteria:** two terminals can run independent flows without manual coordination; one weekly summary export path documented.

---

## Phase E — Credentials and environments

| Item | Why |
|------|-----|
| Migrate any remaining literals (zip, fixed phones) to variables / env / pools | Reproducible + safer sharing |
| `.env.example` with `NTR_LOGIN_PHONE`, `NTR_API_TOKEN`, `HOST`, `RUNS_KEEP_MAX` | Onboarding |
| Never log secret vars (already masked) — audit web flows too | Consistency |

**Exit criteria:** cloning the flows folder alone does not leak production-like phones.

---

## Phase F — Packaging (when needed)

| Item | Why |
|------|-----|
| Regenerate macOS self-installer after server changes (`macos/make-self-installer.mjs`) | Keep installers in sync |
| Keep fat artifacts out of git (already ignored) | Repo size |
| Optional Windows service / scheduled start | Lab always-on box |

---

## Suggested order

~~0. **Phase 0** (security fixes above)~~ **done 2026-09-09**
1. **A** (git)
2. **C** (schema / UI errors)
3. **B** (split, sliced)
4. **D** (ops)
5. **E** (creds)
6. **F** (packaging)

P0-P2 already covered the urgent safety/reliability gaps. **A** and **C** give the best ROI next. **B** is the large refactor — schedule when no live enroll marathon is running.

---

## Quick reference — env knobs

| Variable | Default | Role |
|----------|---------|------|
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `4477` | HTTP port |
| `NTR_API_TOKEN` | (off) | API + WS secret |
| `NTR_LOGIN_PHONE` | (required for login flow) | Existing-user login |
| `RUNS_KEEP_MAX` | `50` | Run folder retention |
| `ADB_PATH` | `adb` on PATH | Platform-tools override |

```powershell
$env:NTR_LOGIN_PHONE="..."; $env:NTR_API_TOKEN="..."; npm start
npm test
```

---

## Non-goals (for now)

- Replacing raw ADB with Appium/Maestro
- Cloud multi-tenant SaaS / remote control over the public internet without a proper auth stack
- Full TypeScript rewrite (optional later; JSDoc types are enough short-term)
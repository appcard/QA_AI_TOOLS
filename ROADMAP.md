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
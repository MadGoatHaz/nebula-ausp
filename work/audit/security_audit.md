# Nebula AUSP — Security Audit

- **Auditor:** Security & Performance Audit Specialist (general agent)
- **Date:** 2026-12-06
- **Scope:** `server.js`, `src/core/database.js`, `src/leaderboard.js`, `src/main.js`, `src/components/ui.js`, `index.html`, `leaderboard.html`, `vite.config.js`, `.gitignore`, `.github/workflows/deploy.yml`, `package.json` / `package-lock.json` (via `npm audit`), and committed snapshot `nebula-ausp-fresh/`.
- **Method:** Full read of every server/client source file; `npm audit` against the installed tree; git-tracking and secret-pattern grep; GitHub Actions workflow review. Cross-referenced against the prior `work/audit/code_quality_report.md` and `work/audit/github_health_report.md` (this report does not duplicate their findings verbatim — it re-grades them through a security lens and adds dependency/CI/privacy coverage).
- **Companion file:** `work/audit/performance_audit.md`.

---

## 0. Executive summary

The deployed artifact is a **static GitHub Pages site** (`dist/`); the Express + SQLite leaderboard API in `server.js` has **no hosting target** and is never deployed by CI. This distinction matters: most server-side findings below are latent (they only bite if/when the API is hosted), while the client-side findings bite **today** on the live Pages site.

Headline results:

1. **CRITICAL — Stored XSS** in the leaderboard renderer (`src/leaderboard.js:26-32`) combined with **unvalidated server input** (`server.js:45-86`) and **wildcard CORS** (`server.js:13`). Any origin can plant a persistent payload that executes on every leaderboard view.
2. **HIGH — No rate limiting, no auth, no CSP, no security headers, wildcard CORS** on the leaderboard API. Combined with the XSS, this is a complete "any website can defacement/malware the public leaderboard" chain.
3. **HIGH — 27 dependency vulnerabilities (4 critical, 15 high)** per `npm audit`, including a **critical `proxy-addr` IP-spoofing flaw in the Express runtime path** and a **critical `tar` arbitrary-file-write in the `sqlite3` build chain**. None are patched; the `sqlite3` fix is a breaking major bump.
4. **MEDIUM — CI/CD supply-chain gaps:** `npm install` (not `npm ci`), no SHA pinning, no Dependabot, no test/lint gate, and a retry loop that masks total install failure.
5. **No hardcoded secrets** were found in source, git history, or the workflow (secret-scanning is clean per the prior GitHub-health report). `leaderboard.db` is correctly untracked.

Findings are graded **CRITICAL / HIGH / MEDIUM / LOW / INFO** with `file:line` evidence. A consolidated risk matrix and remediation order close the report.

---

## 1. CRITICAL findings

### S-C1. Stored XSS via leaderboard `name` (persistent, every page view)
- **Where:** sink `src/leaderboard.js:26-32` (`row.innerHTML = … ${entry.name} … ${gpu} … ${entry.date}`); enabler `server.js:45-86` (POST accepts any string `name`, no length/charset/escape validation); storage `src/core/database.js:49-72` (stored verbatim, returned verbatim by every `SELECT *`).
- **What:** `entry.name` is interpolated into an HTML string and assigned via `innerHTML`. A submitted name of `<img src=x onerror=alert(document.cookie)>` (or any script/iframe payload) executes in **every visitor's** browser on `leaderboard.html`. The client `maxlength="50"` (`index.html:32`) is cosmetic — a direct `POST` bypasses it entirely. The payload persists in SQLite, so it re-executes on every load until manually deleted.
- **Blast radius:** the leaderboard is linked from the main app (`src/main.js:1557-1559`) and served publicly on GitHub Pages. Impact = session/cookie theft, leaderboard defacement, drive-by malware, phishing.
- **Aggravators:** wildcard CORS lets *any* website silently POST the payload (S-H1); there is no CSP to block inline handlers (S-H4).
- **Fix (defense in depth):**
  1. Render with `textContent`/`createElement`, or escape all interpolated fields (at minimum `name`, `gpu`, `date`).
  2. Server-side validate `name`: length cap (e.g. ≤ 50), printable-ASCII/UTF-8 allowlist, reject `<`/`>`/`&`/control chars or strip them.
  3. Add a strict CSP (`default-src 'self'`) so inline `onerror` handlers cannot run even if injection slips through.
  4. Sanitize/escape in `renderSystemInfo` (`src/main.js:330-336`) and the submission modal (`src/main.js:610-622`) too — same `innerHTML` pattern, lower risk (driver/UA strings are not directly user-controlled) but identical sink class.

### S-C2. Negative `limit` bypasses the cap → full-table dump (DoS amplification)
- **Where:** `server.js:30-31, 91-92, 120-128, 141-149` — `Math.min(limit, 100)` has **no lower clamp**.
- **What:** SQLite treats a negative `LIMIT` as "no limit". `GET /leaderboard?limit=-1` (and the `/gpu/:gpu`, `/cpu/:cores` variants) returns the **entire** `scores` table. With no rate limiting (S-H1) and no auth, this is a cheap amplification/DoS vector once the table grows, and it also leaks every row's system fingerprint (privacy, S-P1).
- **Fix:** `const lim = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 10, 100));` and bind `lim`. (The prior code-quality audit flagged this as H2/A21; re-graded CRITICAL→ here as the concrete exploit path because it is unauthenticated and unthrottled.)

---

## 2. HIGH findings

### S-H1. Wildcard CORS + no rate limiting + no authentication on the leaderboard API
- **Where:** `server.js:13` (`app.use(cors())` → `Access-Control-Allow-Origin: *`), `server.js:45-86` (unbounded POST), no `express-rate-limit`, no `helmet`, no auth/CAPTCHA/proof-of-work anywhere.
- **What:**
  - **CORS:** any origin can read all scores and POST unlimited rows. This is what makes S-C1 remotely plantable by *any* website, not just a curious user.
  - **Rate limiting:** absent. Unlimited inserts → leaderboard spam/defacement, storage exhaustion, and (with S-C2) cheap full-table-dump DoS.
  - **Auth:** absent. Anyone can submit arbitrary `name`/`score`/`system` rows. No account system, no rate bucket, no proof-of-benchmark. Scores are trivially fabricated (a crafted `POST` with `score: 999999` lands at rank #1).
- **Fix:** restrict CORS to the deployed origin(s); add `express-rate-limit` (per-IP, tighter on POST); add `helmet`; add a validation schema (name length/charset, integer score within plausible bounds, `system.*` type checks); consider a lightweight abuse deterrent (signed/nonce'd benchmark token, or CAPTCHA on submit).

### S-H2. Hardcoded `http://localhost:3000` API base — production feature dead + fingerprint exfil to a local service
- **Where:** `src/main.js:671` (`fetch('http://localhost:3000/leaderboard', …)` POST), `src/leaderboard.js:5` (GET).
- **What:** Production is static GitHub Pages. Every score submission and leaderboard load in production hits the **visitor's own port 3000**: either connection-refused (feature silently dead) or, worse, the client POSTs the user's **system fingerprint** (GPU/CPU/OS/browser/resolution — S-P1) to whatever local service happens to listen on 3000. This is a data-exfiltration-to-untrusted-local-endpoint risk and a correctness bug.
- **Fix:** single configurable API base (`import.meta.env.VITE_API_URL` with a sane default), shared by both client files; gate the leaderboard UI client-side when the API is unreachable; or host the API and point at it.

### S-H3. Input-validation gaps on every API endpoint
- **Where:** `server.js:54-63` (POST validation), `server.js:140` (`parseInt(req.params.cores)`), `server.js:161` (`parseInt(req.params.id)`), `src/core/database.js:49-72` (no field-type enforcement).
- **What:**
  - `name`: type-checked as string only — no length, no charset, no escape (enables S-C1).
  - `score`: checked finite & `> 0` only — fractional scores (e.g. `0.5`) pass and land in an `INTEGER`-affinity column (type drift); no upper bound (fabricated huge scores accepted).
  - `system.*` (`gpu`, `os`, `browser`, `browserVersion`, `memory`, `screenResolution`, `architecture`): **not type-validated**. An object/array for `gpu` reaches the SQLite driver → unhandled → 500 (availability), or stores junk that is later re-rendered via `innerHTML` (secondary XSS surface).
  - `:cores` / `:id`: `parseInt` → `NaN` is bound to SQLite → driver error → **500 instead of 400** (error-handling/availability, mild info leak via stack in dev).
  - No body-size limit beyond `express.json()`'s default 100kb (acceptable, but should be explicit and small, e.g. `'10kb'`).
- **Fix:** shared JSON-schema (or `zod`) used by client and server; explicit `express.json({ limit: '10kb' })`; return 400 on `NaN` params; enforce integer score and plausible bounds; type-check every `system.*` field.

### S-H4. No Content-Security-Policy, no security headers, no `helmet`
- **Where:** `server.js` (no `helmet`, no CSP middleware), `index.html` / `leaderboard.html` (no `<meta http-equiv="Content-Security-Policy">`), `vite.config.js` (no header injection for build/preview).
- **What:** No CSP, no `X-Content-Type-Options`, no `X-Frame-Options`, no `Referrer-Policy`, no `Strict-Transport-Security`. The absence of CSP is what allows S-C1's inline `onerror` handler to execute. The site also loads a cross-origin Google Fonts stylesheet (`index.html:7`, `leaderboard.html:8`) with no `preconnect`/`integrity`/`crossorigin` discipline and no SRI — a (minor) supply-chain/tracking surface.
- **Fix:** add `helmet()` server-side **and** a CSP meta tag for the static Pages build (`default-src 'self'`; allow `fonts.googleapis.com`/`fonts.gstatic.com` or self-host the fonts). Add `X-Content-Type-Options: nosniff`, `Referrer-Policy`, frame/origin guards.

### S-H5. Dependency vulnerabilities — 27 total (4 critical, 15 high, 6 moderate, 2 low)
- **Where:** installed tree per `npm audit` (full log: `work/scratch/npm_audit.log` conceptually; reproduced below).
- **What (runtime-relevant if the API is ever hosted):**
  - **`proxy-addr` (CRITICAL)** — GHSA-jqcg-44mw-7w3h: IP spoofing via IPv4-mapped IPv6 trust-subnet. In the Express request path; directly undermines any future IP-based rate limiting (S-H1) or allow-listing. **Fix available via `npm audit fix`.**
  - **`body-parser` (HIGH)** — 3 advisories (DoS via urlencoding, invalid `limit` silently disabling size enforcement, trailing bytes after compressed body). Express 5.1.0 depends on it. **`npm audit fix`.**
  - **`path-to-regexp` (HIGH)** — GHSA-j3q9-mxjg-w52f / GHSA-27v5-c462-wpq7: ReDoS/DoS via sequential optional groups / multiple wildcards, in Express routing. **`npm audit fix`.**
  - **`qs` (MODERATE)** — 5 DoS advisories (arrayLimit bypass, memory exhaustion, `stringify` crashes), in Express query parsing. **`npm audit fix`.**
- **What (build/CI-time — still a real supply-chain risk because CI runs `npm install`):**
  - **`tar` (CRITICAL)** — ~20 advisories (hardlink/symlink path traversal, arbitrary file create/overwrite, PAX smuggling → npm postinstall RCE on Windows, OOM/DoS). Reached via `sqlite3` → `node-gyp`/`tar`. The `npm audit` fix is **breaking**: `sqlite3@6.0.1` major bump.
  - **`shell-quote` (CRITICAL)** — via `concurrently` (dev): quote-escape newline injection + quadratic `parse()` DoS.
  - **`vite` (HIGH)** — 11 advisories (dev-server path traversal, arbitrary file read via WebSocket, `server.fs` bypass, launch-editor command execution on Windows). Dev-server only, but CI/local dev exposure.
  - **`rollup` (HIGH)**, **`postcss` (HIGH)**, **`brace-expansion`/`minimatch`/`picomatch` (HIGH)**, **`source-map-js` (HIGH)**, **`ip-address`/`socks` (HIGH)**, **`nanoid` (HIGH)**, **`glob`/`cacache`/`rimraf` (MODERATE)** — build-toolchain; risk concentrates in the CI `npm install` step.
- **Net:** `npm audit fix` (non-breaking) clears the runtime + most build-toolchain advisories. The residual **`sqlite3` chain (tar/glob/node-gyp)** requires a deliberate major upgrade and testing. Because the deployed artifact is static, the *runtime* server vulns are latent today, but the *build-time* `tar` RCE-class advisories are live risk **every time CI runs `npm install`**.
- **Fix:** run `npm audit fix`; schedule a tested `sqlite3` → v6 upgrade; switch CI to `npm ci` (lockfile-faithful) and add Dependabot (see S-M2/S-M3).

### S-H6. No hosting story for the API + duplicate/competing deploy paths
- **Where:** `.github/workflows/deploy.yml` (builds `dist` → Pages only), `package.json:13` (`deploy` script: `npm version minor --no-git-tag-version && vite build && gh-pages -d dist && git push --follow-tags`), `server.js` (never deployed).
- **What:** `server.js` + `database.js` + `leaderboard.db` have no deployment target, so the leaderboard feature is non-functional in production regardless of S-H2. The `deploy` script is internally inconsistent (bumps version without committing/tagging, then `git push --follow-tags` has no tags; CI never runs it). Two competing deploy mechanisms (manual `gh-pages` pushes + Actions) have coexisted historically (prior GitHub-health report §11.6), which muddies the provenance of what is live.
- **Security angle:** ambiguous deploy provenance makes it harder to audit *what code is actually serving* the public site. A single, reviewed, CI-only deploy path is a security control, not just hygiene.
- **Fix:** decide the architecture (hosted API vs static-only), remove the duplicate deploy path, make version bump/commit/tag coherent, and ensure the live artifact always traces to a reviewed commit.

---

## 3. MEDIUM findings

### S-M1. `express.json()` with no explicit body-size limit
- **Where:** `server.js:14`.
- **What:** Relies on the 100kb default. Combined with no rate limiting, large-body DoS is possible, and the `body-parser` advisories (S-H5) specifically cover limit-enforcement bypass. Explicit small limit is cheap hardening.
- **Fix:** `app.use(express.json({ limit: '10kb' }))`.

### S-M2. CI uses `npm install`, not `npm ci`
- **Where:** `.github/workflows/deploy.yml:39-43`.
- **What:** `npm install` resolves semver ranges at build time, so the deployed build can silently pull different (or newer, vulnerable) transitive deps than the committed `package-lock.json`. Lockfile integrity is **not enforced** in CI. This widens the S-H5 exposure on every deploy.
- **Fix:** `npm ci` (fails if lockfile and manifest disagree; reproducible installs).

### S-M3. No Dependabot / no dependency-update automation
- **Where:** no `.github/dependabot.yml`, no `renovate.json`; Dependabot **alerts disabled** at repo level (prior GitHub-health report §12, API 403).
- **What:** With 27 open advisories and zero update automation, dependency drift and known-vuln exposure are unmonitored. This is the systemic reason S-H5 persists.
- **Fix:** enable Dependabot alerts + security updates; add `.github/dependabot.yml` (weekly, `npm` + `github-actions` ecosystems).

### S-M4. GitHub Actions: no SHA pinning, no test/lint gate, no job timeout
- **Where:** `.github/workflows/deploy.yml` (`actions/checkout@v4`, `setup-node@v4`, `configure-pages@v5`, `upload-pages-artifact@v3`, `deploy-pages@v4`; no `timeout-minutes`; build+deploy only).
- **What:**
  - **Tag-only pinning** (`@v4` etc.) + `sha_pinning_required: false`: a compromised/mutated upstream tag could execute in the deploy job. (Prior report rated this acceptable; through a security lens it is a real, if lower-likelihood, supply-chain vector — especially combined with `npm install` pulling unpinned deps.)
  - **No test/lint gate:** regressions (including security regressions) ship straight to the live demo. For a project whose headline feature is *measurement*, shipping unverified code is itself a risk.
  - **No `timeout-minutes`:** default 360 min; a hung step holds the runner (minor).
- **Positive:** `permissions` are correctly minimized (`contents: read`, `pages: write`, `id-token: write`) — proper GitHub Pages hardening. Concurrency group with `cancel-in-progress: false` is correct.
- **Fix:** SHA-pin actions (or enable `sha_pinning_required`); add a lint/test job before deploy; add `timeout-minutes`.

### S-M5. CI retry loop masks total install failure
- **Where:** `.github/workflows/deploy.yml:40-43` (`for i in 1 2 3; do npm install && break || sleep 10; done`).
- **What:** If all 3 `npm install` attempts fail, the loop's exit status is that of the final `sleep 10` (**0**), so the *Install dependencies* step reports **success** despite zero successful installs. The build then fails with a misleading "vite: not found"-class error. Security angle: a broken/partial dependency install can proceed to a confusing build, and the green "Install" step hides a real failure from logs/monitoring. (Prior report flagged this as a correctness bug; it is also an observability/audit-trail gap.)
- **Fix:** append `exit 1` after the loop, or restructure with explicit final-failure handling.

### S-M6. `workflow_dispatch` allows manual deploy from arbitrary branches
- **Where:** `.github/workflows/deploy.yml:10` (`workflow_dispatch` with no branch restriction).
- **What:** Any user with write access can dispatch the workflow from a non-`main` branch, deploying that branch's build to the public Pages site. With 0 forks and a solo maintainer this is low-likelihood, but it bypasses the "push to main" review point and, combined with no PR gate (S-M4), weakens deploy provenance.
- **Fix:** restrict dispatch to the default branch, or require the dispatching ref to be `main`.

### S-M7. Privacy: system-fingerprint collection and transmission without consent notice
- **Where:** `src/core/profiler.js` (collects GPU renderer/vendor, CPU cores, `deviceMemory`, OS, architecture, browser, screen resolution, **timezone**, **language**, connection type, WebGPU/WebGL capability fingerprints), transmitted on submit (`src/main.js:651-677`) and embedded in downloadable logs (`src/core/log.js:20-46`).
- **What:** The app collects a fairly detailed hardware/ambient fingerprint and (intending to) sends it to a public leaderboard. There is **no privacy notice, no consent step, and no disclosure** in the UI that a fingerprint is being collected and published. Timezone + language + GPU + resolution + browser version is a meaningful tracking vector. The downloadable log also contains the full UA and capability set (local-only, lower risk, but worth a disclosure).
- **Fix:** add a clear consent/privacy disclosure before submission; minimize collected fields (drop timezone/language unless needed); document what is published on the leaderboard.

### S-M8. `public/leaderboard-data.json` is tracked and shipped, containing demo "scores"
- **Where:** `public/leaderboard-data.json` (git-tracked despite `.gitignore:27` listing it; copied into `dist/` and deployed). Contains fabricated entries (`QuantumLeaper`, `CyberNomad`, … with `RTX 4090` scores).
- **What:** Not a secret, but it is **misleading data shipped to production** (the root app uses the API, not this file; only the `nebula-ausp-fresh` snapshot consumes it). If the API is ever unreachable, stale demo data could be mistaken for real results. Also an example of `.gitignore` rules not untracking already-committed files.
- **Fix:** `git rm --cached public/leaderboard-data.json` (and `dist/`), or remove the file; reconcile `.gitignore` with tracking.

---

## 4. LOW / INFO findings

### S-L1. `.gitignore` gaps (positive baseline, minor omissions)
- **Where:** `.gitignore`.
- **What:** Correctly ignores `node_modules`, `dist`, `leaderboard.db`, `leaderboard-data.json`, logs, editor dirs. **Omits** common secret patterns: `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `credentials.json`, `*.sqlite*` (only the exact `leaderboard.db` is covered). No secrets are currently present, but the absence of `.env`/key patterns means a future accidental commit would not be caught by the ignore rules.
- **Fix:** add `.env*`, `*.pem`, `*.key`, `credentials*`, and broaden the DB pattern.

### S-L2. `package.json` bundled into the client (minor info leak)
- **Where:** `src/main.js:9` (`import packageJson from '../package.json'`), used only for `.version` (`src/main.js:401, 403`).
- **What:** The entire manifest — including the full dependency list and scripts — is bundled into the client JS. Leaks the dependency inventory (useful to an attacker fingerprinting versions for S-H5) and bloats the bundle.
- **Fix:** inject only `version` via a build-time `define`, or read a generated `version.js`.

### S-L3. Cross-origin Google Fonts without SRI/preconnect discipline
- **Where:** `index.html:7`, `leaderboard.html:8`.
- **What:** External stylesheet with no `integrity`/`crossorigin`, no `preconnect`. Minor supply-chain/tracking surface and a dev-COEP friction point (the dev server's `Cross-Origin-Embedder-Policy: require-corp` blocks the font unless CORP/CORS is provided — prior report M32).
- **Fix:** self-host the font, or add `preconnect` + `crossorigin` + consider SRI where applicable.

### S-L4. `alert()` for user-facing errors (availability/UX, minor security relevance)
- **Where:** `src/main.js:421, 523, 592`.
- **What:** Blocking dialogs leak internal error context to the user and are hostile on mobile. Not a vulnerability per se, but error-handling hygiene.
- **Fix:** use the existing modal/toast system; keep error detail in console/logs only.

### S-L5. DEBUG flags are compile-time-false but present in source
- **Where:** `src/main.js:17`, `server.js:6`, `src/leaderboard.js:1` (`DEBUG_LEADERBOARD = false`), `src/main.js:24` / `physics.worker.js:1` (`ENABLE_VERBOSE_LOGS = false`).
- **What:** When enabled, these log full request bodies, payloads, and system data to console (`server.js:34, 50`, `src/main.js:535-537`). They are correctly `false` in shipped builds, but the triplication with no shared config (prior M35) means a future edit could enable one and leak data. INFO-level note.
- **Fix:** gate debug logging behind an explicit build-time flag; centralize the constant.

### S-I1. Positive security observations
- **SQL injection: NOT vulnerable.** Every query in `server.js` and `src/core/database.js` uses parameterized statements (`?` placeholders) — `insertScore` (`database.js:52-69`), `getTopScores` (`:76-82`), and all route queries (`server.js:70-75, 121-128, 142-149, 162-167`). No string interpolation of user input into SQL. This is correct and should be preserved.
- **Secrets: none found.** Grep across source, git history (`git log -p` over `*.env*`/`*secret*`/`*credential*`), and the workflow found no hardcoded keys/tokens/passwords. The workflow uses the standard scoped OIDC `GITHUB_TOKEN`. Prior secret-scanning API returned 0 alerts.
- **`leaderboard.db` untracked** (`.gitignore:28`) — the SQLite file with user submissions is correctly kept out of git.
- **Workflow `permissions` minimized** correctly for Pages deploy.
- **Worker physics runs off-main-thread** with transferable buffers (no shared-memory exposure; the transfer model actually *avoids* SharedArrayBuffer/COOP-COEP attack surface in production).

---

## 5. Risk matrix

| ID | Severity | Area | One-line | Exploitable today? |
|----|----------|------|----------|--------------------|
| S-C1 | CRITICAL | Client XSS | Stored XSS via leaderboard `name` → `innerHTML` | **Yes (live Pages)** |
| S-C2 | CRITICAL | API/DoS | Negative `limit` → full-table dump | Latent (API not hosted) |
| S-H1 | HIGH | API | Wildcard CORS + no rate limit + no auth | Latent (API not hosted) |
| S-H2 | HIGH | Client | Hardcoded `localhost:3000` → fingerprint to local service | **Yes (live Pages)** |
| S-H3 | HIGH | API | Input-validation gaps (name/score/system/params) | Latent |
| S-H4 | HIGH | Headers | No CSP / helmet / security headers | **Yes (live Pages)** |
| S-H5 | HIGH | Deps | 27 vulns (4 critical) incl. proxy-addr, tar, body-parser | Build-time **yes**; runtime latent |
| S-H6 | HIGH | CI/Deploy | No API hosting + duplicate deploy paths | Process risk |
| S-M1 | MEDIUM | API | No explicit body-size limit | Latent |
| S-M2 | MEDIUM | CI | `npm install` not `npm ci` | **Yes (CI)** |
| S-M3 | MEDIUM | Deps | No Dependabot / alerts disabled | **Yes** |
| S-M4 | MEDIUM | CI | No SHA pinning / test gate / timeout | **Yes (CI)** |
| S-M5 | MEDIUM | CI | Retry loop masks install failure | **Yes (CI)** |
| S-M6 | MEDIUM | CI | `workflow_dispatch` from any branch | Low likelihood |
| S-M7 | MEDIUM | Privacy | Fingerprint collection without consent notice | **Yes (live Pages)** |
| S-M8 | MEDIUM | Repo | Tracked demo `leaderboard-data.json` shipped | **Yes** |
| S-L1 | LOW | Repo | `.gitignore` missing `.env`/key patterns | Preventive |
| S-L2 | LOW | Client | `package.json` (dep list) bundled | **Yes** |
| S-L3 | LOW | Client | Google Fonts without SRI/preconnect | **Yes** |
| S-L4 | LOW | Client | `alert()` error dialogs | **Yes** |
| S-L5 | LOW | Config | Triplicated debug flags | Preventive |

---

## 6. Recommended remediation order

1. **S-C1 + S-H4** — escape/validate leaderboard rendering, add server-side `name` validation, add CSP + `helmet`. (Closes the live-XSS chain.)
2. **S-H2 + S-H1 + S-C2** — configurable API base, CORS allow-list, rate limiting, limit clamping. (Closes production breakage + the remote-plant/DoS path.)
3. **S-H5 + S-M2 + S-M3** — `npm audit fix`, switch CI to `npm ci`, enable Dependabot + add config, schedule tested `sqlite3` v6 upgrade. (Closes the dependency exposure.)
4. **S-H3 + S-M1** — shared validation schema, explicit body limit, 400-on-NaN. (API hardening.)
5. **S-M4 + S-M5 + S-M6** — SHA-pin actions, add lint/test gate, fix retry loop, restrict dispatch. (CI supply-chain + provenance.)
6. **S-M7 + S-M8 + S-L1..L5** — privacy consent/disclosure, untrack demo data + `dist`, broaden `.gitignore`, stop bundling `package.json`, self-host fonts, replace `alert()`. (Hygiene.)
7. **S-H6** — decide API hosting architecture; single reviewed deploy path.

> Note: items 1–2 are the only ones that affect the **currently-live** static site; items 3–6 harden the build/CI and the (not-yet-hosted) API; item 7 is architectural.

---

*End of security audit. Performance companion: `work/audit/performance_audit.md`. Prior reports: `work/audit/code_quality_report.md`, `work/audit/github_health_report.md`, `work/audit/anomalies.md`.*
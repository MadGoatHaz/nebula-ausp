# Security Fixes Applied — Stored XSS in Leaderboard System

**Date:** 2026-12-06
**Agent:** general (Security Fix Implementation Agent)
**Audit reference:** work/audit/security_audit.md (CRITICAL finding: stored XSS via leaderboard `name` → `innerHTML`)
**Branch:** main (changes left uncommitted in working tree for review)

## Vulnerability Summary

Stored XSS: `POST /leaderboard` accepted arbitrary strings with no charset
validation; `database.js` stored them verbatim; `src/leaderboard.js` interpolated
raw `entry.name`, `entry.gpu`, and `entry.date` into `row.innerHTML`, and
`src/main.js` rendered client-influenceable system strings via `innerHTML`.
Client-side `maxlength` was bypassable via direct POST.

## Fixes Applied (defense in depth — 3 layers)

### Layer 1: Safe DOM rendering (primary fix)

**`src/leaderboard.js`**
- Replaced the `row.innerHTML = \`...${entry.name}...\`` template (old lines 26–32)
  with `document.createElement('td')` + `textContent` for all five cells
  (rank, name, score, system, date). Values from the API can now never be
  parsed as markup, even if malicious rows already exist in the DB.
- Replaced the error-row `innerHTML` (old line 40) with `createElement` +
  `textContent` + `setAttribute('colspan', '5')` for consistency.

**`src/main.js` — `renderSystemInfo()` (old lines 330–336)**
- Replaced the `wrapper.innerHTML = '' + ...` block with a `buildInfoRow()`
  helper using `createElement`/`textContent`. GPU renderer, browser, OS, and
  resolution strings are treated as untrusted text.
- DOM structure and CSS classes (`system-info-row`, `system-info-label`,
  `system-info-value`, `system-info-capabilities`) are preserved exactly.

**`src/main.js` — submission modal summary (old lines 610–622)**
- Replaced `systemSummaryHTML` string building + `systemSummary.innerHTML`
  with per-row `div`/`strong`/`createTextNode` construction. Layout equivalence:
  each `<br>`-separated line becomes a block `div`.

### Layer 2: Shared validation module (new file)

**`src/validation.js`** (new, environment-agnostic ESM — works in both Vite
client bundle and Node server):
- `validateName(value)` — string, 1–50 chars after trim, printable only
  (rejects C0/C1/DEL control chars), **rejects** `<`, `>`, `&` with a clear
  error message. Returns `{ valid, value?, error? }`.
- `validateScore(value)` — finite **integer**, `>= 1`, `<= 1,000,000,000`.
- `validateSystem(system)` — type-checks every field:
  - free-text (`gpu`≤200, `os`≤100, `browser`≤100, `browserVersion`≤50,
    `screenResolution`≤32, `architecture`≤50): must be string, then
    **sanitized** (control chars + `<>&` stripped, whitespace collapsed,
    length-capped); empty-after-sanitize → `null`.
  - `cpuCores`: integer 1–4096. `memory`: integer 1–1024 (GB).
  - Unknown keys ignored; missing fields → `null`.
- `validateSubmission(body)` — composes the above; returns
  `{ valid, data?, errors? }` where `data` contains **only** sanitized values.
- `sanitizeText(value, maxLength)` primitive exported for reuse.
- Note: a `/g`-flag regex `.test()` statefulness bug (flaky `lastIndex`) was
  caught during development and fixed with a separate non-global test regex.

### Layer 3: Server + client enforcement

**`server.js` — `POST /leaderboard`**
- Old "basic validation" block (type checks only, no charset/length limits,
  raw `req.body` persisted) replaced with `validateSubmission(req.body)`.
- **Only the sanitized `result.data` + server-assigned `date` is persisted**;
  the raw request body is never stored or forwarded (kills mass-assignment of
  unexpected keys too — `insertScore` only reads known columns anyway).
- 400 responses now include an `errors[]` array describing each violation.

**`src/main.js` — submit handler (`submitBtn` click)**
- Client-side pre-flight using the same shared module: `validateName(name)`
  and `validateScore(finalScoreForSubmit)` run **before** any fetch; invalid
  input shows the specific error in the existing `modal-message` element and
  aborts (buttons are not disabled on the rejection path).
- Submission now sends `nameResult.value` / `scoreResult.value` (trimmed,
  validated) instead of raw input.

## Test Evidence

- `work/scratch/xss_fix_test.mjs` — 47 assertions, **47 passed / 0 failed**
  (log: `work/scratch/test_run.log`). Covers: 8 XSS payload rejections,
  control-char/length/empty/unicode name rules, `/g` statelessness regression,
  9 score boundary cases, system field sanitization + type rejection, full
  submission validation, null/array body rejection.
- `node --check` passes on `server.js`, `src/validation.js`,
  `src/leaderboard.js`, `src/main.js`.
- Live server smoke test (port 3000):
  - `name: "<script>alert(document.cookie)</script>"` → **400** `{"errors":["Name must not contain the characters <, > or &"]}`
  - `score: -5` → **400** `{"errors":["Score must be at least 1"]}`
  - 51-char name + `cpuCores: "8"` → **400** (both errors reported)
  - Valid payload with `gpu: "<img src=x onerror=alert(1)> TestGPU"` → **201**;
    stored DB value verified as `img src=x onerror=alert(1) TestGPU`
    (markup chars stripped). Test row (id=8) deleted afterward.
  - `GET /leaderboard` and `GET /leaderboard/stats` → 200, unchanged behavior.
- DB scan: **0 pre-existing rows** contain `<` or `&` — no data remediation
  required.

## Remaining Risk Notes / Out-of-Scope Observations

1. `src/main.js` lines ~841/~1099 still use `innerHTML` for
   `benchmarkController.getStatus()` — internal-only (interpolates a
   `Math.round`'d integer), not user data. Low risk; recommend converting to
   textContent in a follow-up for uniformity.
2. `src/components/ui.js` and `src/counter.js` use `innerHTML` with static /
   non-user strings only — no action needed.
3. `server.js` duplicate `GET /leaderboard` handler: **already removed** from
   the working tree by a concurrent worker during this session (verified in
   final `server.js` review — single registration remains).
4. Existing audit findings NOT addressed here (separate tickets): wildcard
   CORS, no rate limiting (note: `express-rate-limit` was added to
   package.json by a concurrent worker but is not yet wired into server.js),
   no auth, hardcoded `localhost:3000` in client, negative-`limit`
   full-table dump (`limit` is capped but `parseInt` of a negative yields
   negative limit — SQLite treats negative LIMIT as "no limit"), 27 npm-audit
   vulnerabilities.
5. Changes are **uncommitted** on `main` in the working tree; review and
   commit per team workflow.
6. **Concurrent modification notice:** during this session another worker
   modified files outside my lease scope (index.html, leaderboard.html,
   package.json, package-lock.json, deleted ConvolutionShader.js /
   GodRaysShader.js / counter.js / javascript.svg, added src/core/config.js,
   removed the duplicate GET handler). Those changes were left untouched. My
   deliverables were re-verified intact afterwards (node --check clean,
   47/47 tests pass, validateSubmission wired in server.js).

---

# FIX-API-SEC — API Base URL Externalization + Rate Limiting & Hardening

**Agent:** general (API Configuration & Security Agent) | **Date:** 2026-12-06
**Files changed:** `server.js`, `src/main.js`, `src/leaderboard.js`,
`package.json`, `package-lock.json` (new dep: `helmet@^8.3.0`).
**Verified (untouched):** `src/core/config.js` — already existed and correctly
exports `API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000'`
(Vite statically replaces the env var at build time, so the production bundle
never contains a hardcoded URL).

## 1. Client API base URL externalization (audit S-H2)

- `src/main.js`: added `import { API_BASE_URL } from './core/config.js'`;
  score-submission `fetch('http://localhost:3000/leaderboard', …)` →
  `` fetch(`${API_BASE_URL}/leaderboard`, …) ``.
- `src/leaderboard.js`: same import + fetch change for the leaderboard read.
- Result: zero hardcoded `localhost:3000` refs remain in client code (only the
  documented dev fallback inside `config.js` and the server-side CORS
  allowlist). Production must set `VITE_API_URL` at build time (documented in
  `config.js` header).

## 2. Rate limiting (audit S-H3) — `server.js`

- `import { rateLimit } from 'express-rate-limit'` (v8.7.5 named export;
  API verified against installed `dist/index.d.mts`, not guessed).
- `generalLimiter`: 100 requests / 15 min / IP — applied via
  `app.use('/leaderboard', generalLimiter)` so it covers `/leaderboard`,
  `/stats`, `/gpu/:gpu`, `/cpu/:cores`, `/score/:id` (Express prefix mount).
- `submitLimiter`: 5 requests / 1 min / IP (stricter) — applied on
  `app.post('/leaderboard', submitLimiter, …)` before validation/persistence.
- Both use `standardHeaders: 'draft-7'`, `legacyHeaders: false`, JSON
  `message` bodies.

## 3. CORS lockdown (audit S-H1) — `server.js`

- Wildcard `app.use(cors())` replaced with an origin callback allowlist:
  `https://madgoathaz.github.io` (production) plus localhost/127.0.0.1 dev
  origins (:5173 Vite dev, :4173 preview, :3000 API/static). Origin compared
  case-insensitively (hostname case-insensitivity). Requests without an
  `Origin` header (curl / server-to-server) still pass; disallowed browser
  origins are rejected (`Not allowed by CORS`, no ACAO header emitted).

## 4. Body-size limit — `server.js`

- `app.use(express.json())` → `app.use(express.json({ limit: '10kb' }))`
  (rejects oversized payloads with 413 before they hit handlers).

## 5. Negative-limit full-table-dump fix (audit S-H5) — `server.js`

- New `clampLimit(raw, fallback = 10)` helper: parses, falls back on NaN,
  then `Math.max(1, Math.min(parsed, 100))`.
- Applied to all three limit-consuming GET endpoints: `/leaderboard`,
  `/leaderboard/gpu/:gpu`, `/leaderboard/cpu/:cores`. Previously
  `limit=-5` reached SQLite as `LIMIT -5` (= "no limit", full-table dump);
  now clamped to 1. `/leaderboard/stats` and `/score/:id` take no limit param.

## 6. Security headers — `server.js`

- Installed `helmet@8.3.0` (`npm install helmet --save`; was missing from
  package.json despite being required) and added `app.use(helmet())` as the
  first middleware (HSTS, nosniff, X-Frame-Options, etc.).

## 7. Incidental cleanup

- Removed dead `import path from 'path'` from `server.js` (no remaining use;
  the cleanup agent's intent, import was still present in the working tree).

## Verification

- `node --check` clean on server.js, main.js, leaderboard.js, config.js
  (checked as `.mjs` copies in /tmp/kilo).
- Live smoke test against `node server.js` + real `leaderboard.db` (read-only;
  rate-limit tests used invalid bodies so no rows were inserted):
  10/10 passed — helmet + `RateLimit: limit=100, remaining=99, reset=900` +
  `RateLimit-Policy: 100;w=900` headers; `limit=-5`→1 row, `limit=0`→1,
  `limit=abc`→fallback 10, `limit=99999`→capped; ACAO echoed for
  `https://madgoathaz.github.io`, blocked (500, no ACAO) for evil origin;
  6th invalid POST → 429 with JSON message after 5×400; 12KB body → 413.
  Full log: `work/scratch/api_sec_smoke.log`.

## Notes / remaining risk

- Changes are **uncommitted** on `main` (consistent with prior agents'
  workflow); commit per team review process.
- Production deployment prerequisite: set `VITE_API_URL` to the real API
  origin in the build environment, otherwise the bundle falls back to
  `localhost:3000` (same behavior as dev, but visitors would hit their own
  machine — harmless but non-functional).
- Rate limiters key on `req.ip`; if the API is later deployed behind a
  reverse proxy, `app.set('trust proxy', 1)` (or the correct hop count) must
  be configured or all clients will share the proxy's IP bucket.
- `express-rate-limit` in-memory store is per-process; horizontal scaling
  would require a shared store (e.g. Redis). Fine for single-instance.

---

# FIX-WORKER-STABILITY — Physics Worker Crash / Silent Freeze (C4/A10/P-M6)

**Agent:** general (Worker Stability Agent) | **Date:** 2026-12-06
**Files changed:** `src/physics/physics.worker.js`, `src/main.js`
**Audit reference:** COMPREHENSIVE_AUDIT_REPORT.md findings C4, A10, P-M6

## Problem Summary

1. `physics.worker.js` `self.onmessage` handler (lines 518–615) had **no
   try/catch** and **never posted error messages** to the main thread.
2. `main.js` handled a `'worker_error'` message type that the worker **never
   sent** — the handler was dead code.
3. **No `physicsWorker.onerror` handler** existed in `main.js`.
4. Any uncaught exception in the worker silently detached the physics loop
   forever (the main thread kept rendering stale data with no indication of
   failure).
5. The `alert()` inside the dead `worker_error` handler was unreachable code.

## Fixes Applied

### Fix 1: Worker-side error capture (`src/physics/physics.worker.js`)

- Wrapped the **entire** `self.onmessage` handler body in a `try/catch` block.
- On any uncaught exception, the worker now posts:
  ```js
  { type: 'worker_error', error: error.message, stack: error.stack }
  ```
- The `return` statements inside the try block (init path, uninitialized
  guard, non-buffer guard) continue to work correctly — they exit the try
  block without triggering the catch.
- File grew from 615 to 624 lines (9 lines added: `try {`, `} catch`, and
  the `postMessage` call inside catch).

### Fix 2: Error toast infrastructure (`src/main.js`, lines 74–128)

- Added `showErrorToast(title, message, options)` — a DOM-based floating
  notification that replaces `alert()` for all worker-related errors.
- Supports: title, message body, optional scrollable details section (for
  stack traces), optional retry/reload button with callback, optional
  auto-dismiss timer.
- Uses `createElement` + `textContent` throughout (no innerHTML — consistent
  with the XSS fix pattern from FIX-SEC-XSS).
- Styled to match the existing dark UI theme (rgba backgrounds, monospace
  font, `--danger-color` border, z-index 2000).

### Fix 3: Worker lifecycle management (`src/main.js`, lines 70–291)

- Changed `const physicsWorker` → `let physicsWorker = null` to allow
  reassignment on restart.
- Added `workerRestartCount` / `MAX_WORKER_RESTARTS = 3` to cap automatic
  restart attempts.
- **`createPhysicsWorker()`**: creates the Worker, attaches both `onmessage`
  and `onerror` handlers. Called from `main()` and `restartPhysicsWorker()`.
- **`handleWorkerError(event)`** (new `onerror` handler):
  - Logs error to console and `log.addEvent('error', ...)`.
  - Increments restart counter.
  - If restarts ≤ 3: shows auto-dismiss toast, then calls
    `restartPhysicsWorker()`.
  - If restarts > 3: shows persistent toast with "Reload Page" button.
- **`handleWorkerMessage(e)`** (extracted from inline handler in `main()`):
  - `worker_error` case now: logs error, calls `stopAnimationLoop()`, shows
    toast with "Restart Worker" button (no more dead `alert()`).
  - `initialized` case: resets `workerRestartCount` to 0 on successful init;
    guards `renderLoop()` with `animationFrameId === null` check to prevent
    double-loops on restart.
  - All other message handling preserved identically.
- **`stopAnimationLoop()`**: cancels pending `requestAnimationFrame` and
  nulls `animationFrameId`.
- **`restartPhysicsWorker()`**: terminates old worker, resets all simulation
  state (`dataView`, `bufferReady`, `initialBufferReceived`,
  `readyForBenchmark`, `activeParticleCount`, `stats.consumed`), stops
  animation loop, clears particle instances, creates new worker, sends init.

### Fix 4: Dead code removal (`src/main.js`)

- Removed the entire inline `physicsWorker.onmessage = (e) => { ... }` block
  from `main()` (old lines 531–600, ~70 lines) — replaced with a single
  `createPhysicsWorker()` call.
- The dead `alert(\`Physics worker crashed!...\`)` inside the `worker_error`
  case is eliminated (the handler now uses `showErrorToast` instead).
- Two remaining `alert()` calls (system capabilities init failure at line 668,
  log download failure at line 770) are in unrelated error paths and were
  **not** in scope for this fix.

## Verification

- `node --check` passes on both `src/physics/physics.worker.js` and
  `src/main.js` (exit code 0).
- Grep confirms: zero remaining `worker_error` alert() calls; `createPhysicsWorker()`
  called at 3 sites (definition, restart, main init); `physicsWorker.postMessage`
  at 3 sites (restart init, main init, animate buffer handback).
- No other files modified.

## Behavioral Changes

| Scenario | Before | After |
|----------|--------|-------|
| Worker throws uncaught exception | Silent freeze; render loop continues with stale data forever | Worker posts `worker_error`; main thread stops loop, shows toast with restart button |
| Worker `onerror` fires (load failure, etc.) | No handler; silent failure | Toast shown; auto-restart up to 3 times; then persistent "Reload Page" prompt |
| Worker restarts successfully | N/A (no restart existed) | `workerRestartCount` resets to 0; render loop restarts cleanly |
| Worker crashes 4+ times | N/A | Persistent toast with "Reload Page" button; no more auto-restart |

## Notes / Remaining Risk

- The `showErrorToast` function uses inline styles rather than a CSS class.
  This is intentional for a single-use error notification; if more toast
  types are needed later, a proper CSS component should be extracted.
- Worker restart resets all simulation state but does **not** preserve
  benchmark in-progress state. If a benchmark is running when the worker
  crashes, the benchmark will stall (its `resolveStateUpdate` promise will
  never resolve). A follow-up could add benchmark cancellation on worker
  error.
- The `restartPhysicsWorker()` function does not attempt to recover the
  SharedArrayBuffer/transferable buffer state — it creates a completely
  fresh worker with a new buffer. This is the safest approach but means
  any in-flight particle data is lost on restart.
- Changes are **uncommitted** on `main` (consistent with prior agents'
  workflow); commit per team review process.
---

# FIX-BENCH-ISOLATION — Real Benchmark Stage Isolation (audit C2 / A7 / A8)

**Agent:** general (Benchmark Correctness Agent) | **Date:** 2026-12-06
**Files changed:** `src/core/benchmark.js`, `src/components/scene.js`, `src/main.js`.
**Test artifacts:** `work/scratch/bench_flow_test.mjs` → log `work/scratch/test_run.log`;
build log `work/scratch/vite_build.log`.

## Problem (from audit)

The three gauntlet stages were **not isolated at all** — every stage rendered
the full scene, so the GPU/CPU/Combined scores did not measure what they claim:

1. `benchmark.js` set `composer.enabled = true/false`. `EffectComposer` has no
   `enabled` property — this silently created a dead JS field; post-processing
   always ran.
2. `nebulaMaterials.forEach(m => m.visible = ...)` set `visible` on **materials**.
   Visibility lives on `Object3D` (meshes); `Material` has no `visible` —
   another silent no-op. The nebula meshes were never even returned from
   `createScene`, so hiding them was impossible.
3. Consequently the only real difference between stages was physics quality /
   BH mass; render workload was identical in all three.

## Fixes applied

### `src/components/scene.js`

- Added `nebulaMeshes[]`: each nebula shell mesh is now collected alongside its
  material (materials array kept — `main.js` still drives `uTime` uniforms).
- Return object now includes `bloomPass` (was missing) and `nebulaMeshes`,
  alongside the already-returned `composer`, `filmPass`, `vignettePass`.

### `src/main.js`

- Destructures `bloomPass`, `nebulaMeshes`, `vignettePass` from `createScene`.
- `sceneElements` passed to the benchmark changed from
  `{ composer, accretionDisk, nebulaMaterials }` to
  `{ composer, bloomPass, filmPass, vignettePass, accretionDisk, nebulaMeshes }`.
  `nebulaMaterials` removed from this object (it was only used by the no-op
  toggles; the render loop still uses its own destructured copy for uniforms).

### `src/core/benchmark.js`

- New `applyStageSceneConfig({ postProcessing, heavyVisuals })` — the single
  place scene toggles happen, using **real** three.js mechanisms:
  - `Pass.enabled` per pass (bloom/film/vignette). Verified against installed
    three r164: `Pass.js` defines `this.enabled = true`; `EffectComposer.render`
    skips disabled passes and gives `renderToScreen` to the last **enabled**
    pass — so with all effects off the base `RenderPass` still draws the scene
    (no black screen). The `RenderPass` is never touched.
  - `Mesh.visible` on `accretionDisk` and each `nebulaMeshes` entry.
- Stage wiring (all fake `composer.enabled` / `material.visible` assignments
  removed):
  - `runMaxQSearch` — explicit baseline (all passes on, visuals visible) so
    calibration is deterministic even after a cancelled/invalidated prior run.
  - `runGpuTest` — **max render load**: all post passes on + disk & nebula
    visible, lightest physics (`simple`, mass 600k). `avgGpuTime` = wall time
    of `composer.render()` incl. the full post chain under max scene load.
  - `runCpuTest` — **min render load**: bloom/film/vignette off + disk &
    nebula hidden, heaviest physics (`extreme`, mass 2M). `avgCpuTime` =
    physics-worker round-trip; render contribution minimized (not zero).
  - `runCombinedTest` — full load both sides (`complex`, mass 1M); `avgFps` =
    sustained throughput under combined GPU+CPU load.
  - `cancel()` / `complete()` — restore the baseline scene config so an
    aborted or invalidated run can't leave post-processing disabled and the
    scene stripped for the rest of the session (necessary now that toggles
    actually work).
- Large comment block added above `applyStageSceneConfig` documenting what
  each stage measures now that isolation is real.

## Verification

- `node --check` clean on all three modified files.
- `vite build` (production bundle) succeeds — exit 0
  (log: `work/scratch/vite_build.log`; only the pre-existing >500 kB chunk
  warning).
- New flow test `work/scratch/bench_flow_test.mjs`: **22/22 assertions pass**
  (log: `work/scratch/test_run.log`). Covers:
  - Full state machine IDLE → 5× Max-Q rounds (pass/pass/fail/fail/fail,
    finer-step fallback, `maxQValue = 20000`) → GPU → CPU → Combined → COMPLETE,
    `finalScore` sane (35600 for the synthetic samples), 3 stages logged.
  - Per-stage scene assertions: GPU/Combined = all passes enabled + meshes
    visible; CPU = passes disabled + meshes hidden; Max-Q = baseline.
  - Physics sequence `simple/600000 → extreme/2000000 → complex/1000000`.
  - Regression guard: `composer.enabled` fake property is **never** created.
  - `cancel()` and `complete(true)` restore the baseline scene.
  - `sceneElements = null` path does not throw.
- `Pass.enabled` / EffectComposer skip semantics verified directly in
  `node_modules/three/examples/jsm/postprocessing/` (not guessed).

## Remaining risk notes / out-of-scope

1. **Metric-window semantics unchanged (audit items 5–6):** `avgGpuTime` is
   still main-thread wall time around `composer.render()` (includes driver/
   submission overhead, not pure GPU time), and `avgCpuTime` is the worker
   round-trip which still overlaps render frames. Isolation is now real at the
   *workload* level (CPU stage minimizes render work) but the timers themselves
   were not re-instrumented — that requires changes in `main.js`'s render loop
   and is a separate ticket.
2. Stars, jets, photon ring, and the moon remain visible in the CPU stage
   (they are cheap); only the audit-named heavy elements (post chain,
   accretion disk, nebula shells) are toggled. Toggling more objects would
   change score comparability with historical runs.
3. Scores from runs before this fix are not comparable to runs after it —
   the CPU-stage number will now be meaningfully lower (less render work
   competing for the main thread).
4. Changes are **uncommitted** on `main` in the working tree, consistent with
   prior agents' workflow.

---

# LINT-01 — ESLint + Prettier Setup and Code Quality Cleanup

**Date:** 2026-12-06
**Agent:** general (Code Quality Tooling Agent)
**Task:** Phase 2 of work/audit/testing_infrastructure_report.md — add
linting/formatting tooling and clean up existing code
**Full setup doc:** work/audit/linting_setup.md

## Tooling installed / configured

- devDependencies: `eslint@10.16.0`, `@eslint/js@10.0.1`,
  `eslint-config-prettier@10.1.9`, `eslint-plugin-prettier@5.5.7`,
  `prettier@3.10.2`, `globals`
- `eslint.config.js` — flat config (ESLint 10; `.eslintrc` unsupported):
  browser block for `src/`, worker block for `src/physics/`, node block for
  `server.js`/`vite.config.js`; rules per task spec (`no-unused-vars` error,
  `no-unreachable` error, `consistent-return` warn, `no-console` warn allowing
  warn/error, `no-empty` error, `prefer-promise-reject-errors` error)
- `.prettierrc` — `semi: true`, `singleQuote: false`, `tabWidth: 2`,
  `trailingComma: "es5"`, `printWidth: 100` (exact task spec)
- `.prettierignore` — dist, node_modules, nebula-ausp-fresh, work, db, lockfile
- `package.json` scripts (verbatim per spec): `lint`, `lint:fix`, `format`,
  `format:check`

## Code fixes applied (39 baseline lint errors → 0 errors)

1. **src/components/scene.js** — 4 `onBeforeRender`/`onAfterRender` callbacks:
   unused three.js signature params renamed `_scene/_camera/_geometry/
   _material/_group` (20 `no-unused-vars` errors).
2. **src/core/profiler.js** — `[\d\.]` → `[\d.]` (`no-useless-escape`);
   WebAssembly SIMD/threads probes: dead `wasmSIMDTest`/`wasmThreadsTest`
   bindings removed (module construction is the probe), `catch (e)` →
   `catch (_)` (5 errors).
3. **src/main.js** — removed unused `gui`, `stars` from `createScene`
   destructuring; removed dead `let lastTime = 0`; removed unused `gpuVendor`,
   `os`, `hasWasm`, `hasRayTracing` from `renderSystemInfo` destructuring;
   `updateParticles(particleCount, elapsedTime)` → `_elapsedTime`; empty catch
   in the particle-reset promise resolver given an explanatory comment
   (`no-empty`); `initializeParticles` (dead, zero call sites) kept with a
   justified `eslint-disable-next-line no-unused-vars` — reset-flow area, wire
   up or delete in a later ticket.
4. **src/physics/physics.worker.js** — removed dead `accelerations` variable
   **and** its ~6 MB unused `Float32Array` allocation at init (memory win);
   removed dead `markConsumed()` (logic inlined by the seed loop);
   `let vy = 0` → `let vy` (`no-useless-assignment`).
5. **src/validation.js** — justified `eslint-disable-next-line no-control-regex`
   on `CONTROL_CHARS_RE` (the sanitizer must intentionally match control
   characters to strip/reject them).
6. **src/core/benchmark.js** — return-in-finally queued-reset chaining
   annotated with justified `eslint-disable-next-line no-unsafe-finally`;
   deliberately NOT restructured (exception-semantics change belongs with the
   `resetParticlesSafely` deadlock ticket).
7. **Tree-wide format normalization** — `eslint --fix` + `prettier --write`
   over `src/` (2-space indent, double quotes, 100-col, ES5 trailing commas),
   plus `server.js`/`vite.config.js` (config-covered, cleaned ad hoc);
   `src/style.css` normalized by Prettier.

## Verification

- `npm run lint`: baseline **3420 problems (39 errors, 3381 warnings)** →
  final **0 errors, 22 warnings, exit 0**. Remaining warnings are by design:
  21× `no-console` (debug logs; strip/route via `src/core/log.js` pre-prod) +
  1× `consistent-return` (benchmark queue chaining).
- `npm run format:check`: all matched files conform.
- `npm run build` (vite): exit 0, ~700 ms (chunk-size warning pre-existing).
- `node --check`: clean on every edited file.
- Logs: `work/scratch/lint_baseline.log`, `lint_fix_run.log`,
  `lint_final.log`, `format_run.log`, `build_after_lint.log`.

## Coordination notes

- A sibling agent (resetParticlesSafely deadlock fix) was active on `main.js`
  during setup; a board INFO was posted before the tree-wide format pass and
  all edit targets were re-verified after the sibling completed. No conflicts.
- ESLint disable-comment gotcha discovered: `-- description` suffix on
  `eslint-disable-next-line` did not survive the fix/format pass; use a plain
  directive plus separate prose comments.
- Changes are **uncommitted** on `main`, consistent with prior agents.

---

# FIX-DEADLOCK-C5-A11 — resetParticlesSafely Deadlock + Resolver Race Condition

**Date:** 2026-12-06
**Agent:** general (Stability Fix Agent)
**Audit reference:** C5/A11 (untimed promise on a single shared `resolveStateUpdate` slot; cross-resolving concurrent callers; permanent reset deadlock)
**Branch:** main (changes left uncommitted in working tree for review)

## Problem Summary

- `main.js` used one module-level `resolveStateUpdate` function slot for all
  worker state-change confirmations. `resetParticlesSafely()` (sandbox slider,
  scenario presets) and `onBenchmarkStateChange()` (benchmark stages) both
  installed their resolver into that same slot.
- **Cross-resolution:** a benchmark stage change arriving while a sandbox
  reset was pending would resolve the reset's promise early (the old code even
  force-resolved a pending resolver "best-effort" before installing its own),
  leaving the other caller's `await` hanging or resolving with wrong timing.
- **Permanent deadlock:** the await was untimed. If the worker never confirmed
  — crash (C4/A10) or hidden-tab rAF throttling preventing the piggybacked
  `physics_update` (which carries `stateChanged`) from ever being sent —
  `particleResetInProgress` stayed `true` forever and every subsequent reset
  queued into `pendingParticleReset` indefinitely. Same for the benchmark's
  `awaitingSync` path.

## Fixes Applied

### 1. New `src/core/stateUpdateCoordinator.js` (per-request resolver map)

- `StateUpdateCoordinator` class: `Map` of `requestId → {resolve, reject,
  timer, label}`; ids generated as `su-<n>` (monotonic, unique).
- `request(label, prepare)`: acquires a FIFO mutex, runs `prepare()` (the
  caller applies `simState`/`stateChanged` only while holding the lock, so no
  source can interleave), registers the resolver under a fresh correlation id,
  and awaits confirmation.
- **Timeout (default 5000 ms, `STATE_UPDATE_TIMEOUT_MS`):** rejects the
  promise, deletes the pending entry, clears the timer, logs a structured
  `state_update_timeout` event via `onLog` (wired to `log.addEvent`), and the
  `finally`-block releases the mutex — so `particleResetInProgress` is cleared
  and queued resets drain instead of deadlocking.
- `confirm(requestId)`: resolves exactly the one waiter whose id the worker
  echoed; unknown/stale ids return `false` (logged, ignored).
- `rejectAll(reason)`: fails every pending waiter (worker crash/restart);
  their `finally`-blocks release the mutex so queued callers recover.
- `activeRequestId` getter: the id of the in-flight request, piggybacked onto
  outgoing worker messages; `isBusy`/`snapshot()` for telemetry/tests.

### 2. `src/main.js` wiring

- Removed the shared `resolveStateUpdate` slot entirely; instantiated
  `stateUpdater = new StateUpdateCoordinator({timeoutMs: 5000, onLog → log.addEvent})`.
- `handleWorkerMessage` `state_updated` case: now resolves via
  `stateUpdater.confirm(e.data.stateUpdateId)` only; messages without an id
  (fire-and-forget bhMass tweaks) are ignored; stale confirmations log a
  `console.warn` and are dropped.
- `worker_error` message case and `restartPhysicsWorker()`: call
  `stateUpdater.rejectAll(...)` so waiters fail fast instead of burning the
  full timeout against a dead/stopped worker.
- `resetParticlesSafely()`: awaits `stateUpdater.request("sandbox-reset",
  prepare)`; the existing `try/catch/finally` now also covers timeout
  rejections, clearing `particleResetInProgress` and draining
  `pendingParticleReset`.
- `onBenchmarkStateChange()`: awaits `stateUpdater.request("benchmark",
  prepare)` — the resolver-stealing block is deleted. On rejection (timeout /
  worker failure) it logs, aborts the run via `benchmarkController.cancel()`,
  restores the button/status/sandbox-control UI, and returns normally (stage
  runners are fire-and-forget, so rethrowing would be an unhandled rejection).
  A no-op state change now resolves immediately instead of hanging.
- `animate()` piggyback: outgoing state-change messages now carry
  `stateUpdateId = stateUpdater.activeRequestId` when a correlated request is
  in flight.

### 3. `src/physics/physics.worker.js` protocol update

- Both `state_updated` replies now echo `stateUpdateId: data.stateUpdateId`
  (the id received on the piggybacked `physics_update` message), enabling
  exact per-request resolution on the main thread.

## Test Evidence

- `work/scratch/state_update_test.mjs` → `work/scratch/state_update_test_run.log`:
  **43/43 assertions pass**, covering:
  1. Happy path: prepare under lock, id registration, matching confirm only.
  2. **No cross-resolution:** concurrent requests serialize; confirming A
     never resolves B; B resolves only on its own confirm.
  3. **Deadlock broken:** unconfirmed request rejects at timeout, logs,
     releases mutex, drains the queue; late confirm is a no-op; a later
     healthy request recovers (the exact C5 scenario).
  4. `rejectAll` unblocks waiters; mutex released.
  5. `prepare()` throwing propagates and releases the mutex.
  6. End-to-end protocol sim with fake worker echoing ids: 6 interleaved
     sandbox+benchmark requests, unique ids, each resolved to its own caller.
  7. Worker crash mid-run: pending rejects, post-restart request resolves.
- `npm run lint`: **0 errors, 22 warnings** (unchanged pre-existing baseline:
  21× `no-console` + 1× `consistent-return`).
- `npm run format:check`: all files conform.
- `npx vite build`: exit 0 (~670 ms).
- `node --check`: clean on `src/main.js`, `src/core/stateUpdateCoordinator.js`,
  `src/physics/physics.worker.js`.
- Logs: `work/scratch/lint_deadlock_fix.log`, `vite_build_deadlock.log`,
  `state_update_test_run.log`.

## Behavioral Changes / Notes

- State updates that previously could hang forever now fail within 5 s; the
  sandbox UI recovers automatically and the benchmark aborts as invalid
  (correct: measurements against an unconfirmed worker state are meaningless).
- `bhMass`-only slider changes remain fire-and-forget (worker applies them
  smoothly; no confirmation awaited) — unchanged semantics.
- The `pendingParticleReset` last-write-wins coalescing for rapid slider input
  is preserved.
- Out of scope (noted, untouched): metric wall-clock timers (audit items 5–6,
  pending main.js re-instrumentation ticket); benchmark.js
  `return-in-finally` restructure (lint disable retained per LINT-01 note).
- Changes are **uncommitted** on `main`, consistent with prior agents.

---

# TEST-INFRA-T0-T1 — Vitest + Supertest Testing Framework (Phase T0/T1)

**Agent:** general (Testing Infrastructure Agent) | **Date:** 2026-12-06
**Task:** work/audit/testing_infrastructure_report.md Phase 2 items T0–T1 —
install the test framework, make the API testable, stand up the first tests
**Full setup doc:** work/audit/testing_setup.md

## Files changed / created

- **package.json** — devDeps added: `vitest@5.1.2`,
  `@vitest/coverage-v8@5.1.2`, `supertest@7.3.2`, `jsdom@31.0.1`; scripts
  added (verbatim per task spec): `test` (vitest watch), `test:run`
  (vitest run), `test:coverage` (vitest run --coverage).
- **vitest.config.js** (new) — default `node` environment; jsdom for UI
  tests via per-file `// @vitest-environment jsdom` docblock (Vitest 5
  removed `environmentMatchGlobs` — mechanism verified against installed
  5.1.2 types, not guessed); include `tests/**/*.{test,spec}.{js,mjs,cjs}`;
  coverage v8 (text/html/lcov → `coverage/`), scoped to `server.js`,
  `src/core/**`, `src/validation.js`; no thresholds yet (smoke-level suite —
  ≥70% core / 100% routes gates planned for T1–T3).
- **tests/unit/constants.test.js** (new) — 3 tests locking the shared
  particle-protocol values.
- **tests/integration/api.smoke.test.js** (new) — 7 Supertest tests over
  `createApp(":memory:")`: factory boots w/o port, helmet header, empty-table
  GET 200 `[]`, valid POST 201 + rank/id, row reflection, XSS-name 400 +
  errors[] (C1 guard), negative-limit clamp (S-H5 guard).
- **.gitignore** — `coverage` added.
- **server.js** — refactored to `export async function createApp(dbPath)`
  returning `{ app, db }`; all six route bodies byte-identical; `init()` +
  `listen()` moved behind an entry-point guard
  (`import.meta.url === pathToFileURL(process.argv[1]).href`) so imports have
  zero side effects; `PORT` now `process.env.PORT || 3000` (M33); startup
  logs preserved.
- **src/core/database.js** — `initializeDatabase(dbPath)` optional param
  (`":memory:"`/temp-file for tests); default unchanged (repo-root
  leaderboard.db).
- **src/core/constants.js** (new) — M35 dedup module: `PARTICLE_STRIDE=6`,
  `INACTIVE_X_THRESHOLD=99998`, `INACTIVE_SENTINEL=99999`, `MAX_PARTICLES=
  500000`.
- **src/main.js + src/physics/physics.worker.js** — wired to constants.js
  (worker aliases `PARTICLE_STRIDE as STRIDE`, 15 call sites untouched); all
  duplicated magic numbers removed (grep-verified: zero 99998/99999/
  `|| 500000`/`= 6` remain in either file).

## Verification

- `npm run test:run`: **10/10 passed** (2 files) — `work/scratch/test_run.log`.
- `npm run test:coverage`: 10/10 passed; baseline server.js 47.6% stmts,
  validation.js 75.7%, database.js 60% — `work/scratch/coverage_run.log`.
- `npm run lint`: **0 errors**, 22 warnings = exact pre-existing baseline
  (LINT-01) — `work/scratch/lint_test_infra.log`.
- `prettier --check` on every touched file: clean.
- `npm run build`: exit 0 (685 ms) — worker's new constants import bundles
  correctly — `work/scratch/vite_build_test_infra.log`.
- `node --check` ×5 clean; direct boot on 3000 → 200 + original logs;
  `PORT=3100` boot → 200; vitest import proves side-effect freedom.

## Coordination notes

1. **Lease contention handled per protocol:** FIX-DEADLOCK-C5-A11 held an
   active lease on src/main.js + src/physics/physics.worker.js when this task
   started; constants wiring for those two files was deferred, board INFO
   posted. The agent completed, released the lease, confirmed via board they
   had not touched any STRIDE/sentinel/MAX_PARTICLES code, and authorized the
   wiring — targets re-verified post-completion before editing. No conflicts.
   (Their lease registration had overwritten my DEV_LOG line; re-added.)
2. **fixes_applied.md** is a shared append-only doc — re-read before append
   (now 649 lines pre-append), per the convention established by FIX-API-SEC.
3. Rate-limit headroom in the smoke suite is deliberate (2 POSTs vs 5/min,
   ~5 GETs vs 100/15min). The full T3 suite needs a rate-limit bypass hook —
   noted in testing_setup.md §6/§8, not implemented (out of scope).

## Remaining risk notes / out-of-scope

1. Coverage thresholds not set — adding them now would fail (smoke-level
   suite); gate values planned for T1–T3 (testing_setup.md §2).
2. `npm run lint`/`format` still cover `src/` only; extend to `tests/` +
   add `eslint-plugin-vitest` when the suite grows (report §2.2a).
3. CI gate (lint → test:run → build, deploy `needs: ci`) is a separate
   infra ticket (report I1/§2.2e) — this task makes it possible, does not
   wire it.
4. Changes are **uncommitted** on `main`, consistent with prior agents.

---

# CI-FIX-01 — Dependabot Enablement + CI/CD Workflow Repair

**Agent:** general (CI/CD Infrastructure Agent) | **Date:** 2026-12-06
**Full doc:** work/audit/ci_fixes.md (probe history, SHA table, alert breakdown)
**Audit references:** github_health_report.md §11–§12, testing_infrastructure_report.md I1

## Files changed / created

- **`.github/dependabot.yml`** (new) — version: 2; npm + github-actions
  ecosystems; weekly (Mon 09:00 UTC); npm minor+patch updates grouped into a
  single PR (`groups.npm-minor-and-patch`), majors/security stay individual;
  `open-pull-requests-limit: 10`; `deps`/`deps-dev`/`ci` commit prefixes.
- **`.github/workflows/deploy.yml`** (rewritten) — six fixes:
  1. **Retry-loop bug fixed:** old `npm install && break || sleep 10` loop
     exited 0 via the trailing `sleep` when all retries failed, masking total
     install failure. New loop: `if npm ci; then exit 0; fi` per attempt;
     after exhaustion → `::error::` annotation + **`exit 1`**.
  2. **`npm install` → `npm ci`** in both jobs (lockfile-faithful installs).
  3. **New `ci` job** (`needs: ci` on deploy): `npm ci` → `npm run lint` →
     `npm run format:check` → `npm run test:run` — closes the I1 CI-gate
     ticket; deploys are now gated behind lint/format/tests.
  4. **`timeout-minutes: 15`** on both jobs (was default 360).
  5. **Node 20 → 26** via `env.NODE_VERSION` (matches local v26.14.0; Node 20
     EOL 2026-04; sqlite3 verified loading on Node 26 locally).
  6. **SHA pinning** on all 5 actions (latest patch of previous major — no
     behavior change; tags kept as comments): checkout `11d5960` (v4.4.0),
     setup-node `49933ea` (v4.4.0), configure-pages `983d773` (v5.0.0),
     upload-pages-artifact `56afc60` (v3.0.1), deploy-pages `d6db901`
     (v4.0.5). SHAs resolved live via GitHub API (annotated tags peeled).

## Dependabot alerts + security updates — ENABLED via API (no manual steps)

- Confirmed disabled first: `GET .../dependabot/alerts` → 403.
- `PATCH -f security_updates_enabled=true` → no-op (invalid field); GraphQL
  introspection → no enable mutation (only `dismissRepositoryVulnerabilityAlert`).
- **Working command:**
  `gh api -X PATCH repos/MadGoatHaz/nebula-ausp -F 'security_and_analysis[dependabot_security_updates][status]=enabled'`
  → verified `enabled` via GET; re-testing the alerts endpoint flipped 403→200
  (the toggle activates alerts + security updates together).
- **105 alerts surfaced immediately** (3 critical / 52 high / 38 medium / 7
  low in the confirmed 100-item sample): proxy-addr CRITICAL, tar cluster
  (~15 CVEs incl. 2 CRITICAL), shell-quote CRITICAL, vite/rollup/postcss/
  picomatch/qs/body-parser/brace-expansion/minimatch/path-to-regexp/etc.
  Confirms + supersedes security_audit's "27 npm-audit vulns". **Remediation
  is a separate security ticket** — security-update PRs will now auto-arrive.
- 20 of the sampled alerts come from the **stale nested `nebula-ausp-fresh/`
  package-lock.json** (tracked duplicate of the project) — deletion
  recommended as a cleanup ticket.

## Verification

- **actionlint v1.7.12**: deploy.yml + repo-wide scan → exit 0, zero findings.
- **dependabot.yml**: js-yaml parse OK; structure asserted (v2, ecosystems,
  schedule, group, limit).
- **Local gate runs** (exact ci-job commands): `npm run lint` exit 0 (0 errors
  / 22 baseline warnings); `npm run format:check` exit 0; `npm run test:run`
  **exit 1 — 3 failures, all in TEST-T1-UNIT's in-flight files**
  (database.test.js ×1, profiler.test.js ×2; 37/40 pass, both original suites
  green). Not a CI-fix regression; re-run after that ticket completes.
  Logs: `work/scratch/ci_fix_gates.log`, `work/scratch/ci_fix_test_run.log`.

## Notes / remaining risk

- First CI run will exercise `npm ci` + Node 26 + sqlite3 end-to-end for the
  first time — low risk (works locally on v26.14.0, same platform as runner)
  but unproven until a push happens.
- Coordinate the commit/push with TEST-T1-UNIT completion so the new gate
  isn't born red.
- Actions major upgrades (checkout v7, setup-node v7, configure-pages v6,
  upload-pages-artifact v5, deploy-pages v5) deferred to Dependabot PRs.
- Changes are **uncommitted** on `main`, consistent with prior agents.

---

# DB-OPT-01 — Database & API Performance Optimization

**Agent:** general (Database Optimization Agent) | **Date:** 2026-12-06
**Full doc:** work/audit/db_optimizations.md (per-finding detail + evidence)
**Audit references:** performance_audit.md P-M10 (WAL), P-M11 (uncached stats),
P-H7 / P-L4 (ROW_NUMBER over full table), P-M17 (no cache/ETag/compression);
also closes P-M12 (duplicated inline SQL) and fixes latent TEST-T1-F1.

## Files changed

- **src/core/database.js** — WAL + `synchronous=NORMAL` PRAGMAs; per-connection
  stats cache (TTL 30 s + invalidation on insert); `getRankForScore` + `RANK_SQL`
  correlated-COUNT rank replacing every `ROW_NUMBER()`; `getScoreById` now returns
  the true global rank (TEST-T1-F1 fix); index comments expanded.
- **server.js** — `compression()` middleware (new dep `compression@^1.8.2`);
  `sendJson()` helper (Cache-Control + strong ETag + `If-None-Match`→304);
  POST rank via `getRankForScore`; inline SQL in `/gpu`, `/cpu`, `/score` routes
  replaced with `database.js` helper calls (P-M12 dedup).
- **package.json / package-lock.json** — added `compression@^1.8.2`.
- **tests/unit/database.test.js** — 11 new optimization tests; TEST-T1-F1
  assertion inverted (`rank` 1 → 3).
- **tests/integration/api.caching.test.js** (new) — 7 caching/compression tests.

## What changed (per finding)

1. **P-M10 WAL:** `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;` on every
   `open()` — readers no longer block during writes. In-memory DBs stay `'memory'`
   (WAL is a no-op, harmless for the test suite).
2. **P-M11 stats cache:** `getStatistics` memoized on the db connection
   (`db.__statsCache`), TTL 30 s, invalidated inside `insertScore`; exported
   `invalidateStatsCache`. Per-connection storage ⇒ no cross-test bleed.
3. **P-H7 / P-L4 rank:** `COUNT(*)+1 WHERE score > ?` (O(log n) on
   `idx_scores_score`) replaces `ROW_NUMBER() OVER (…)` in all read helpers
   (correlated `RANK_SQL` subquery, single round-trip) and the POST rank lookup
   (`getRankForScore`). Ties now share a rank (competition ranking).
4. **Indexes:** the four required indexes (score/gpu/cpuCores/date) already
   existed (P-I4); verified + documented, none added.
5. **P-M17 caching:** global `compression()`; `Cache-Control: public, max-age=30,
   stale-while-revalidate=60` + strong SHA-1 ETag + 304 on cacheable GETs;
   `no-store` on the POST mutation.

## Verification

- `tests/unit/database.test.js`: **21/21 pass** (10 pre-existing + 11 new).
- `tests/integration/api.caching.test.js` + `api.smoke.test.js`: combined DB/API
  run **35/35 pass**.
- `npm run lint`: 0 errors / 22 baseline warnings (unchanged).
  `npm run format:check`: clean. `node --check` clean on both edited source files.
- Live HTTP smoke (temp DB, :3199): WAL `-wal`/`-shm` sidecars created;
  Cache-Control/ETag/Vary headers present; POST `no-store` + rank; real 304.
- Logs: `work/scratch/{db_opt_smoke,db_unit_test,my_tests,live_smoke_result}.log`.

## Coordination notes

1. **Lease:** DB-OPT-01 registered in work/DEV_LOG.md covering
   src/core/database.js, server.js, tests/, work/audit/. Sibling BUGFIX-T1
   (ses_db279f911…) confirmed via board they deferred TEST-T1-F1 (getScoreById
   rank) to this lease and are handling TEST-T1-F2 (profiler SIMD) + F3
   (validation g-flag) on files outside this scope. I confirmed F1 is already
   covered here (board reply board_03a29e9e…).
2. **Unrelated suite failures:** during this task the full run showed 2 failures
   in `profiler.test.js` / `validation.test.js` — those are BUGFIX-T1's in-flight
   F2/F3 tests on files outside this lease, **not** caused by DB-OPT-01. My three
   DB/API test files pass 35/35 in isolation.
3. **fixes_applied.md** is shared append-only — re-read before append (808 lines
   pre-append), per the FIX-API-SEC convention.
4. Changes are **uncommitted** on `main`, consistent with prior agents.

---

# RENDER-PERF-01 — Rendering Performance Optimization (P-H1…P-H10)

Full detail: `work/audit/rendering_optimizations.md`. Summary of changes:

- **P-H1** `src/components/scene.js`: `antialias: true` removed from the main
  `WebGLRenderer` (dead weight under EffectComposer — RenderPass draws to the
  composer RT; canvas MSAA never applied). No composer-RT MSAA added (cost >
  benefit for an additive/bloom-dominated scene). Visually neutral.
- **P-H2** `scene.js` + `main.js`: `devicePixelRatio` clamped to
  `min(dpr, 2)` (`MAX_PIXEL_RATIO`, `currentPixelRatio()`); re-read on monitor
  change via exact-`(resolution: Xdppx)` media-query watcher + re-clamp in
  `onResize`; `applyPixelRatio()` keeps renderer AND composer pixel ratios in
  sync (EffectComposer caches its own — verified vs installed three r164).
  Optional adaptive downscale implemented: scale ladder [1, 0.75, 0.5] owned
  by scene.js, driven by main.js on true-average-FPS (1 Hz eval; down after 3
  consecutive <40 fps s, up after 10 consecutive >55 fps s), **gated off during
  benchmark runs and reset to native at benchmark start** so scores stay
  comparable. Kill-switch: `ADAPTIVE_DPR_ENABLED`.
- **P-H3**: stage isolation already landed via BENCH-FIX-C2-A7-A8 (real
  per-pass `enabled` toggling); half-res bloom + GUI toggles documented as
  visual-quality-risk follow-ups, not applied.
- **P-H4** `scene.js`: nebula reduced **3 shells → 2** (dropped middle purple
  r=15000 shell; kept outer blue r=20000 + inner magenta r=10000 with original
  speeds/scales/colors) — ~1/3 of per-pixel 3D-simplex full-screen fragment
  cost removed. Benchmark isolation iterates `nebulaMeshes` generically →
  no structural change; depth-buffer/particle-occlusion impact: none.
- **P-H8** `vite.config.js`: `manualChunks` splits `three` (core+addons) and
  `lil-gui` into stable vendor chunks; explicit `build.target`
  `["es2020","chrome90","edge90","firefox90","safari14"]` (src/ verified
  ES2020-max syntax). Measured: app chunk 576 kB/~149 kB gzip → **79.9 kB /
  25.2 kB gzip**; three 494 kB/126 kB gzip cached independently.
- **P-H9** `main.js`: per-frame `benchmarkStatusEl.innerHTML = getStatus()`
  replaced by 10 Hz poll + full-string change-detection (timer is toFixed(1) →
  ≤10 real changes/s; idle = zero rewrites). All 4 one-shot status writes
  routed through `setBenchmarkStatusText()` which invalidates the cache (no
  stale-cache regression). True static/live DOM split deferred: needs
  benchmark.js `getStatus()` refactor — file outside this lease, actively owned
  by MEM-BENCH-01 (board-confirmed compatibility, board_ed9e0a75).
- **P-H10** `main.js`: metric text (fps/particles/consumed/physicsCpu/
  renderTime) throttled 60 Hz → **4 Hz** with per-element change-detection
  (`setMetricText` skips unchanged rounded values); `performance.memory`
  polled 60 Hz → **1 Hz**; `"N/A"` fallback written once. Benchmark data path
  (`recordMetrics` per-frame values) untouched. Perf-graph redraws (P-M15,
  MEDIUM) left per-frame — out of P-H scope, documented follow-up.
- **P-M2 (side fix)** dead `starRenderer` second `WebGLRenderer` deleted
  (canvas never appended, nothing rendered into it, carried the same wasted
  antialias + unclamped DPR — a live GL context for nothing).

**Verification:** `node --check` ×3 clean; `npm run lint` 0 errors / 24
warnings (22 baseline + 2 new no-console for rare user-visible adaptive-DPR
logs; the 2 transient benchmark.js errors mid-task were MEM-BENCH-01's
in-flight imports, gone by final run — not mine); prettier clean on my 3 files
(wrote only src/main.js + src/components/scene.js — never repo-wide, to avoid
MEM-BENCH-01's in-flight benchmark.js); `npm run test:run` **76/76 exit 0**
(`work/scratch/test_run_render_perf.log`); `npm run build` exit 0 with chunk
split verified (`work/scratch/vite_build_render_perf.log`); three r164 API
surface verified against installed node_modules; `rg` dangling-ref scan clean.
Visual quality: no browser/GPU here — verified via build/tests/static/reasoning
(antialias removal neutral; clamp no-op ≤2×; nebula trade audit-prescribed;
throttles preserve displayed values + benchmark data path). Recommend manual
`npm run dev` pass on hi-dpi display as final sign-off.

**Coordination:** MEM-BENCH-01 lease overlap check board-confirmed zero
overlap + throttle compatibility. DEV_LOG lease RENDER-PERF-01 registered and
signed out. Changes **uncommitted** on `main`, consistent with prior agents.

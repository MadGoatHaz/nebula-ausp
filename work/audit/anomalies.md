# Nebula AUSP — Anomalies Register

Discrete, individually verifiable anomalies. The first five confirm (and cite evidence for) the items pre-flagged by the explore agent; the remainder were found during the full-source audit. Each entry: **ID · severity · location · evidence · status**.

---

## Pre-flagged items (all CONFIRMED)

### A1 · HIGH · Duplicate `/leaderboard` route
- **Location:** `server.js:28-42` and `server.js:88-103`.
- **Evidence:** Two byte-identical `app.get('/leaderboard', …)` handlers. Express binds the first; the second ("debug listing hook") is dead code and will silently mislead anyone editing one copy expecting both to change.
- **Note:** `server.js:158` also comments `GET /leaderboard/:id` while the actual route is `GET /leaderboard/score/:id` — comment/route drift in the same file.

### A2 · MEDIUM · Orphan `GodRaysShader.js` (+ dead `ConvolutionShader` import)
- **Location:** `src/components/GodRaysShader.js` (172 lines), `src/components/ConvolutionShader.js` (71 lines).
- **Evidence:** Grep across the repo shows no importer of either module anywhere in `src/`, `index.html`, or `leaderboard.html`. Additionally `GodRaysShader.js:12` does `import { ConvolutionShader } from './ConvolutionShader.js'` and never references it — a dead import even inside the orphan file. ~243 lines of unreachable code ship in the source tree (and both copies exist in `nebula-ausp-fresh/`).

### A3 · LOW · Dead `counter.js` (Vite scaffold leftover)
- **Location:** `src/counter.js` (9 lines).
- **Evidence:** Not imported by `src/main.js`, `src/leaderboard.js`, or any HTML file (grep-verified). It is the unmodified Vite vanilla-template counter. Same-category leftovers: `src/javascript.svg` (unreferenced asset) and the fresh copy's identical files.

### A4 · LOW · Broken favicon reference
- **Location:** `leaderboard.html:5` — `<link rel="icon" type="image/svg+xml" href="/nebula-ausp/vite.svg" />`.
- **Evidence:** `vite.svg` exists only in `nebula-ausp-fresh/public/`; the root `public/` contains only `leaderboard-data.json`, `NebulaLogo.png`, `screenshot.png`. Every leaderboard page load 404s the favicon. `index.html` has no favicon link at all (implicit `/favicon.ico` 404).

### A5 · HIGH · Version drift between root and fresh copy
- **Location:** `package.json` (root) vs `nebula-ausp-fresh/package.json`.
- **Evidence:**
  | Field | Root | `nebula-ausp-fresh/` |
  |---|---|---|
  | version | `0.9.21` | `0.0.0` |
  | three | `^0.164.1` | `^0.177.0` |
  | vite | `^7.0.6` | `^6.3.5` |
  | lil-gui | `^0.19.2` | `^0.20.0` |
  | gh-pages | devDependency | **dependency** |
  | server stack | express/cors/sqlite/sqlite3 | absent |
  The fresh copy is also architecturally divergent: `PARTICLE_STRIDE = 8` vs `6`, different UI API (`createUI, initUI, updateUI`), static `leaderboard-data.json` leaderboard, older N-body worker. Both copies are git-tracked (`git ls-files`). The root project is even *named* `nebula-ausp-fresh` (root `package.json:2`).

---

## Additional anomalies found during audit

### A6 · CRITICAL · Stored XSS via leaderboard name
- **Location:** `src/leaderboard.js:26-32` (`innerHTML` with raw `entry.name`), `server.js:45-86` (no name validation), `src/core/database.js:49-72` (stored verbatim).
- **Evidence:** `row.innerHTML = \`…<td>${entry.name}</td>…\`` — any `<script>`/`<img onerror>` payload submitted as a name executes on every leaderboard view. Client `maxlength="50"` (`index.html:32`) is bypassable via direct POST.

### A7 · CRITICAL · Benchmark post-processing disable is a no-op
- **Location:** `src/core/benchmark.js:197, 222, 247` — `this.sceneElements.composer.enabled = …`.
- **Evidence:** Three's `EffectComposer` has no `enabled` property (only passes do); the assignment creates an unused field. Bloom/film/vignette keep rendering during the "CPU Stress Test" that claims to disable post-processing.

### A8 · CRITICAL · Nebula visibility toggle is a no-op
- **Location:** `src/core/benchmark.js:199, 224, 249` — `nebulaMaterials.forEach(m => m.visible = …)`.
- **Evidence:** `nebulaMaterials` holds `ShaderMaterial`s; visibility lives on meshes. The nebula meshes are created locally in `scene.js:308-309` and never returned (`scene.js:320`), so they can never be hidden. The CPU stage is not isolated from GPU load.

### A9 · HIGH · Hardcoded `http://localhost:3000` in production client
- **Location:** `src/main.js:671`, `src/leaderboard.js:5`.
- **Evidence:** Deployment target is static GitHub Pages (`package.json:6`, `deploy.yml`). Production pages POST the user's system fingerprint to the visitor's own port 3000.

### A10 · HIGH · Worker crash freezes the app silently
- **Location:** `src/main.js:506-575` (handles `'worker_error'` the worker never sends), `src/physics/physics.worker.js:518-615` (no try/catch/onerror reporting), no `physicsWorker.onerror` in main.
- **Evidence:** Buffer ping-pong is the only liveness channel; a worker exception permanently stalls `animate()` (`main.js:971-973`) with zero diagnostics.

### A11 · HIGH · `resetParticlesSafely` deadlock + shared-resolver race
- **Location:** `src/main.js:108-165`, `src/main.js:762-767`, `src/main.js:516-519`.
- **Evidence:** Untimed promise on `resolveStateUpdate`; `particleResetInProgress` never clears on worker silence (hidden tab throttles rAF → no buffer return → worker never sees the state change). The benchmark callback resolves *any* pending resolver before installing its own, so concurrent callers cross-resolve.

### A12 · HIGH · Max-Q search can return `maxQValue = 0`
- **Location:** `src/core/benchmark.js:177-191, 391-420`.
- **Evidence:** Search starts at 0 particles (always passes); failure path re-tests `lastPassedCount` (wasting 4.5 s/stage); all-fail ⇒ `maxQValue = 0` ⇒ all gauntlets run with zero particles.

### A13 · MEDIUM · `Log.complete()` called twice on invalid runs
- **Location:** `src/core/benchmark.js:465` + `491-493`; signature `src/core/log.js:171`.
- **Evidence:** Duplicate FINAL SCORE sections and duplicate `benchmark_complete` events in downloaded logs; second argument `{ invalid: true }` silently ignored.

### A14 · MEDIUM · Dead second WebGL context `starRenderer`
- **Location:** `src/components/scene.js:37-50`.
- **Evidence:** Created, styled, never rendered to, never appended, never returned, never disposed. Consumes one of the browser's ~8–16 WebGL contexts for nothing.

### A15 · MEDIUM · Star twinkle never runs (missing color attribute)
- **Location:** `src/components/scene.js:120-134` vs `88-91`.
- **Evidence:** `updateStars` reads `starGeometry.attributes.color`; only `position` is ever set, so `colors` is always `null`. Called every 100 ms from `main.js:1058-1062` for zero effect. `PointsMaterial` also lacks `vertexColors`.

### A16 · MEDIUM · Scenario presets corrupt the BH-mass slider
- **Location:** `src/main.js:931-933` vs `817-833` vs `src/components/ui.js:48`.
- **Evidence:** Preset writes raw mass (e.g. 400000) into a slider remapped to 1–10 → DOM clamps to 10 while `simState.bhMass` keeps 400000; label stale; next input jumps mass to the 5e7 end of the exponential map.

### A17 · MEDIUM · Ghost particles: instance count never shrinks
- **Location:** `src/main.js:1464-1480`.
- **Evidence:** `count = Math.max(count, visibleParticles)` + 50 000-per-frame update cap ⇒ stale matrices/colors for instances beyond the current visible set keep rendering at old positions after count reductions or camera moves.

### A18 · MEDIUM · Dead worker allocations (~8 MB) and dead `markConsumed`
- **Location:** `src/physics/physics.worker.js:33, 527` (`accelerations` — never used), `:32` (`masses` — written, never used in forces), `:61-69` (`markConsumed` — never called).
- **Evidence:** Grep-verified; `consumeAndRespawn` (`:254-257`) duplicates the counter logic inline.

### A19 · MEDIUM · `initializeParticles()` never called
- **Location:** `src/main.js:168-201`.
- **Evidence:** Grep shows definition only. Vestigial bootstrap; worker self-seeds on `init` (`physics.worker.js:529`).

### A20 · MEDIUM · Dead database helpers; duplicated SQL in routes
- **Location:** `src/core/database.js:88-125` (exported, never imported) vs `server.js:70-75, 121-128, 142-149, 162-167` (inlined equivalents).
- **Evidence:** Grep-verified; two sources of truth per query.

### A21 · MEDIUM · Negative `limit` → full-table dump
- **Location:** `server.js:30-31, 91-92, 120, 128, 141, 149`.
- **Evidence:** `Math.min(limit, 100)` without lower clamp; SQLite treats negative LIMIT as unlimited. `?limit=-1` returns every row.

### A22 · MEDIUM · WebGPU detection uses non-standard `adapter.info`
- **Location:** `src/core/profiler.js:125-181`.
- **Evidence:** Spec requires `await adapter.requestAdapterInfo()`; `info.vendor`/`info.architecture` are undefined ⇒ the block always throws into its catch ⇒ WebGPU GPU detection silently never works. Ray-tracing feature names checked are speculative.

### A23 · MEDIUM · Two different session IDs in one log
- **Location:** `src/core/log.js:18` and `:61`.
- **Evidence:** `generateSessionId()` called twice; header ID ≠ `benchmark_start` event ID. `substr` deprecated at `:66`.

### A24 · MEDIUM · `composer`/`physicsCpu` metrics mislabeled
- **Location:** `src/main.js:557, 996-998, 1096`.
- **Evidence:** "Physics CPU ms" spans message latency + worker step + main-thread render time; "GPU Render ms" is JS command-submission time, not GPU execution.

### A25 · MEDIUM · Unstyled benchmark log entries
- **Location:** `src/main.js:707` emits `log-entry log-${level}`; `src/style.css` defines only `.log-message*` classes.
- **Evidence:** No `.log-entry`/`.log-info`/`.log-warn`/`.log-danger`/`.log-success` rules exist ⇒ log panel renders unstyled.

### A26 · MEDIUM · Phantom "Phase 3" Rust/WASM documentation
- **Location:** `RUST_SETUP.md` (entire), `src/core/profiler.js:138, 157` ("Phase 3" comments).
- **Evidence:** No Rust tooling, no wasm artifacts, no benchmark stage referencing WASM physics anywhere in the repo.

### A27 · MEDIUM · Invalid runs enable Submit but server rejects score 0
- **Location:** `src/core/benchmark.js:459-488` (enables buttons even when invalid), `server.js:60` (`score <= 0` → 400), `src/main.js:692-700`.
- **Evidence:** Sub-6-FPS machines (see `MIN_SAMPLES_PER_STAGE = 60`, `benchmark.js:22`) always get invalid runs ⇒ enabled Submit always fails with "Server error: 400".

### A28 · LOW · Unused destructures / fields / imports
- **Location:** `src/main.js:32` (`gui`, `stars`), `src/main.js:1293` (`_tempVector2`), `src/components/scene.js:31-34` (`anisotropyExt` discarded), `src/core/benchmark.js:66` (`physicsWorker` field), `src/main.js:1526` (`initialLifetime` write-only), `server.js:3` (`path` import), `src/components/GodRaysShader.js:12` (ConvolutionShader import), `src/components/scene.js:1526`-area jet `initialLifetime`.
- **Evidence:** Grep-verified write-only or read-never declarations.

### A29 · LOW · Fixed-timestep accumulator is a no-op
- **Location:** `src/main.js:978-983`.
- **Evidence:** Loop only decrements `accumulator`; no physics steps (worker self-times). Comment claims fixed-interval physics.

### A30 · LOW · `benchmarkStatusEl.innerHTML` rewritten every frame
- **Location:** `src/main.js:1043-1045` + `src/core/benchmark.js:496-510`.
- **Evidence:** Live-timer HTML string assigned via innerHTML 60×/s during benchmarks.

### A31 · LOW · Git-tracked files that `.gitignore` says should be ignored
- **Location:** `dist/screenshot.png`, `public/leaderboard-data.json` (tracked per `git ls-files`; `.gitignore` lists `dist` and `leaderboard-data.json`).
- **Evidence:** Ignore rules do not untrack committed files; `leaderboard-data.json` is dead in the root app (only the fresh copy uses it).

### A32 · LOW · Jet system allocates 8 000 particles, uses 1 500
- **Location:** `src/components/scene.js:11, 209` vs `src/main.js:1518-1551`.
- **Evidence:** `MAX_JET_PARTICLES = min(len, 1500)`; `visibleJetParticles` always equals the cap (pointless variable); 6 500 dead objects with `Vector3`s.

### A33 · LOW · `mainGui.show(mainGui._hidden)` — private API
- **Location:** `src/main.js:578-580`.
- **Evidence:** Reads lil-gui private `_hidden` field; no public toggle exists; breaks on library update.

### A34 · LOW · `connection` field type switches string → object
- **Location:** `src/core/profiler.js:22` vs `65-71`.
- **Evidence:** Initialized `'Unknown'` (string), later assigned an object; string-consuming code would break.

### A35 · LOW · Event horizon can exceed the visible accretion disk
- **Location:** `src/physics/physics.worker.js:51-53` (≈1357 at max mass) vs `src/components/scene.js:170` (disk outer radius 400).
- **Evidence:** Particles consumed in empty space outside the rendered disk at high BH mass.

### A36 · LOW · "Extreme (Collisions)" label with no collisions implemented
- **Location:** `src/components/ui.js:39-44` vs `src/physics/physics.worker.js:594-606`.
- **Evidence:** 'extreme' = neighbor intensity 0.9 + turbulence 0.15; no collision detection exists anywhere.

---

## Summary counts

| Severity | Count | IDs |
|---|---|---|
| CRITICAL | 3 | A6, A7, A8 |
| HIGH | 6 | A1, A5, A9, A10, A11, A12 |
| MEDIUM | 16 | A2, A13–A27 (subset), see body |
| LOW | 17 | A3, A4, A25, A28–A36, remainder |

All pre-flagged explore-agent items (A1–A5) confirmed with evidence. Full narrative analysis and remediation plan: `work/audit/code_quality_report.md`.
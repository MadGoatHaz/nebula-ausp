# Nebula AUSP — Exhaustive Code Quality Audit

- **Auditor:** Senior Code Quality Auditor (general agent)
- **Date:** 2026-12-06
- **Scope:** All source files — `server.js`, `src/**` (main, scene, ui, benchmark, log, profiler, database, physics worker, shaders), `index.html`, `leaderboard.html`, `style.css`, `package.json`, `vite.config.js`, `.github/workflows/deploy.yml`, `.gitignore`, docs, and the committed `nebula-ausp-fresh/` snapshot.
- **Method:** Full read of every source file; cross-file grep to verify dead-code and reference hypotheses; git history/tracking inspection.
- **Companion file:** `work/audit/anomalies.md` (discrete anomaly list, including the five pre-flagged items).

---

## 0. Executive summary

The project is a Three.js black-hole/nebula particle simulator with a benchmarking suite and a SQLite-backed leaderboard. The rendering and worker code shows real performance engineering (buffer ping-pong, instancing, LOD, ring-buffer graphs), but the codebase carries **serious correctness and security defects** that undermine its two headline features:

1. **The benchmark does not measure what it claims.** The "GPU" and "CPU" gauntlet stages fail to isolate their workloads (post-processing disable is a no-op; nebula hiding is a no-op), the particle-count search can terminate at 0 particles, and "physics CPU ms" actually measures worker round-trip including main-thread render time. Scores are not comparable across systems in the way the UI implies.
2. **The leaderboard is a stored-XSS vector and is broken in production.** User-supplied names are rendered with `innerHTML`; CORS is wildcard; there is no rate limiting; and the client hardcodes `http://localhost:3000`, so the deployed GitHub Pages site talks to the visitor's own machine.
3. **Large dead-code surface.** An entire divergent project snapshot (`nebula-ausp-fresh/`), orphaned shaders, a dead second WebGL context, dead worker allocations (~8 MB), dead database helpers, dead UI references, and phantom documentation (Rust "Phase 3").

Findings are graded **CRITICAL / HIGH / MEDIUM / LOW** with file:line evidence.

---

## 1. CRITICAL findings

### C1. Stored XSS via leaderboard `name` (and echoed system fields)
- **Where:** `src/leaderboard.js:26-32` (`row.innerHTML = ... ${entry.name} ... ${gpu} ...`), enabled by `server.js:45-86` (POST accepts any string `name`; no length/charset validation) and `src/core/database.js:49-72` (stores it verbatim).
- **What:** Any visitor of `leaderboard.html` executes attacker-supplied HTML/JS. `maxlength="50"` on the client input (`index.html:32`) is trivially bypassed (direct POST). The payload is persistent — every leaderboard page view re-executes it.
- **Impact:** Session/data theft, leaderboard defacement, drive-by malware on the public site.
- **Fix:** Render with `textContent` / `createElement` (or escape), validate `name` server-side (length, printable charset), add a CSP (`default-src 'self'`), and sanitize/escape in `renderSystemInfo` too (`src/main.js:330-336`, `610-622` interpolate GPU/browser strings into `innerHTML` — lower risk since driver strings are not user input, but the pattern is the same).

### C2. Benchmark stage isolation is fictional — `composer.enabled` and material `.visible` are no-ops
- **Where:** `src/core/benchmark.js:197-199, 222-224, 247-249`.
- **What:**
  - `this.sceneElements.composer.enabled = false` — `EffectComposer` has **no** `enabled` property (only individual passes do); the assignment just creates an unused field. Post-processing (bloom + film + vignette) keeps rendering during the "CPU Stress Test" that claims to disable it.
  - `this.sceneElements.nebulaMaterials.forEach(m => m.visible = ...)` — `nebulaMaterials` is an array of `ShaderMaterial`s; Three.js visibility lives on `Object3D` (the meshes), not materials. The nebula meshes are never returned from `createScene` (`src/components/scene.js:320`), so they cannot be toggled at all.
- **Impact:** The three gauntlet stages differ only in particle quality/mass; "GPU render time" during the CPU test includes full post-processing, and "physics CPU" includes render time (see M9). Benchmark scores are scientifically meaningless and not comparable between users.
- **Fix:** Toggle each pass (`bloomPass.enabled`, `filmPass.enabled`, `vignettePass.enabled`) or `composer.passes`; return the nebula meshes (or a group) from `createScene` and toggle `.visible` on the objects.

### C3. Hardcoded `http://localhost:3000` API base — production leaderboard broken + traffic directed at arbitrary local service
- **Where:** `src/main.js:671` (`fetch('http://localhost:3000/leaderboard', ...)`), `src/leaderboard.js:5`.
- **What:** The deployed site is static GitHub Pages (`package.json:6` homepage, `.github/workflows/deploy.yml`). In production every score submission and leaderboard load hits the **visitor's own port 3000**: either connection-refused (feature dead) or, worse, a POST of the user's system fingerprint (GPU/CPU/OS/browser) to whatever local service happens to listen there.
- **Fix:** Single configurable API base (e.g. `import.meta.env.VITE_API_URL` with a sane default), shared by both client files; serve the API from a deployed host or clearly gate the feature client-side when unreachable.

### C4. Worker crash = silent permanent freeze; error path is unreachable
- **Where:** `src/main.js:506-575` (handles a `'worker_error'` message type the worker never sends), `src/physics/physics.worker.js:518-615` (no try/catch, no error reporting), `src/main.js` (no `physicsWorker.onerror`).
- **What:** The buffer ping-pong (main → worker → main) is the only liveness channel. Any uncaught worker exception detaches the loop forever: `animate()` early-returns (`src/main.js:971-973`), the UI freezes, and nothing is logged or surfaced. The `alert()` at `src/main.js:523` is dead code.
- **Fix:** Wrap worker `onmessage` body in try/catch and post `{type:'worker_error'}`; set `physicsWorker.onerror` in main; on failure, surface an in-page error and stop/restart the loop deliberately.

### C5. `resetParticlesSafely` can deadlock forever; `resolveStateUpdate` is a cross-caller race
- **Where:** `src/main.js:108-165` (promise with no timeout), `src/main.js:762-767` (`onBenchmarkStateChange` resolves *any* pending resolver then installs its own), `src/main.js:516-519`.
- **What:**
  - The `await new Promise(resolve => { resolveStateUpdate = resolve; })` never times out. If the worker never confirms (crash per C4, or a hidden tab: rAF is throttled → no `physics_update` is sent back → worker never receives the piggy-backed state change), `particleResetInProgress` stays `true` and **all subsequent resets queue forever**. `pendingParticleReset` keeps only the last request, so intermediate counts are dropped.
  - `resolveStateUpdate` is a single slot shared by `resetParticlesSafely` and the benchmark's `onBenchmarkStateChange`. Concurrent callers resolve each other's promises: a benchmark state change can falsely satisfy a pending particle reset (and vice versa), so `resetParticlesSafely` proceeds believing the worker confirmed a reset it never saw.
- **Fix:** Per-request resolver map (or a proper request/response protocol with ids), a timeout that rejects and clears `particleResetInProgress`, and mutual exclusion between sandbox resets and benchmark-driven changes.

---

## 2. HIGH findings

### H1. Wildcard CORS + no rate limiting + no auth on the leaderboard API
- **Where:** `server.js:13` (`app.use(cors())`), `server.js:45-86`.
- **What:** Any origin can read all scores and POST unlimited rows. Combined with C1, any website can silently plant XSS payloads in the public leaderboard. No `express-rate-limit`, no `helmet`, no input schema beyond the basic type check (`server.js:54-63`).
- **Fix:** Restrict CORS to the deployed origin, add rate limiting, add a validation schema (name length/charset, score bounds/integer, `system` field types), add `helmet`.

### H2. Negative `limit` bypasses the cap → full-table dump
- **Where:** `server.js:30-31, 91-92, 120, 128, 141, 149` — `Math.min(limit, 100)` has no lower clamp.
- **What:** SQLite treats a negative `LIMIT` as "no limit". `GET /leaderboard?limit=-1` (and the gpu/cpu variants) returns the entire table. Easy amplification/DoS once the table grows.
- **Fix:** `const lim = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 10, 100));`

### H3. Max-Q search can legitimately terminate at `maxQValue = 0` → meaningless benchmark
- **Where:** `src/core/benchmark.js:177-191, 391-420`.
- **What:** The search starts at `runMaxQSearch(0)` — 0 particles always PASS (≥58 FPS trivially), so `lastPassedCount = 0`. On failure the controller recurses to `runMaxQSearch(this.lastPassedCount)` and **re-tests the same count** (wasting a full 3 s + 1.5 s warm-up stage each time). If every candidate fails, `maxQValue = lastPassedCount = 0` and all three gauntlets run with zero particles; the final score is then dominated by the (meaningless) FPS term.
- **Fix:** Start from a nonzero baseline, never re-test a known-passed count, and refuse to run gauntlets with `maxQValue === 0` (mark run invalid).

### H4. `Log.complete()` invoked twice on invalid runs; bogus second argument
- **Where:** `src/core/benchmark.js:465` (`this.log.complete(0, { invalid: true })`) and `491-493` (`this.log.complete(this.results.finalScore)` unconditionally).
- **What:** An invalid run writes the FINAL SCORE section twice, pushes two `benchmark_complete` events, and passes a second argument that `Log.complete(score)` (`src/core/log.js:171`) ignores. Downloaded logs are corrupted.
- **Fix:** Single terminal call path; extend `Log.complete(score, meta)` if metadata is wanted.

### H5. Invalid benchmark enables "Submit Score", but the server rejects `score <= 0`
- **Where:** `src/core/benchmark.js:459-488` (enables submit even when `invalid` → `finalScore = 0`), `server.js:60` (`newScore.score <= 0` → 400), `src/main.js:692-700`.
- **What:** Users of slow machines (see M13 — `MIN_SAMPLES_PER_STAGE = 60` makes runs invalid below ~6 FPS) get an enabled Submit button that always fails with "Server error: 400" and a generic error message. UX dead end with no explanation.
- **Fix:** Keep Submit disabled for invalid runs, or surface the server message and a "run was invalid" explanation.

### H6. Dead second WebGL context (`starRenderer`) — wasted context + GPU memory
- **Where:** `src/components/scene.js:37-50`.
- **What:** A full `WebGLRenderer` is created, styled, and positioned — then never rendered to, never appended to the DOM, never returned. It consumes one of the browser's limited WebGL contexts (≈8–16) and a framebuffer set for nothing. The comment ("separate renderer for stars to avoid flickering") describes an intent that was never wired up; stars render in the main scene (`scene.js:103-105`).
- **Fix:** Delete it. If a star layer is truly wanted, implement it deliberately (or render stars to a texture) and dispose it on teardown.

### H7. Scenario presets corrupt the BH-mass slider (two sources of truth)
- **Where:** `src/main.js:817-833` (slider remapped to 1–10 with exponential mapping) vs `src/main.js:931-933` (`ui.sandboxControls.bhMass.value = simState.bhMass`, e.g. 400000) vs `src/components/ui.js:48` (HTML declares min 50000 / max 1000000).
- **What:** Preset assignment writes a raw mass into a slider whose DOM range is 1–10 → value clamps to 10 while `simState.bhMass` keeps the preset value; the label is never refreshed; the next user input jumps the mass discontinuously (slider 10 maps to 5e7, preset said 4e5). The HTML attributes and the JS remap disagree permanently.
- **Fix:** One mapping module; presets should write the *slider position* (inverse map) and update the label, or drop the remap and keep a linear slider with a sane max.

### H8. Ghost particles: `particleInstances.count` never shrinks + 50k update cap
- **Where:** `src/main.js:1464-1480` (`instancesToUpdate = min(visible, 50000)`, `count = max(count, visibleParticles)`).
- **What:** When the visible set shrinks (particle-count reduction, camera move, culling), instances beyond the new visible set keep their **stale** matrices/colors and keep rendering — leftover particles hanging in space at old positions. Instances 50 000–80 000 are always drawn with transforms from up to N frames ago whenever the visible count exceeds the per-frame update cap.
- **Fix:** Track the last rendered count and shrink `count` deliberately (or fade); raise/align the update cap with the render cap, or round-robin updates with a documented visual trade-off.

### H9. `nebula-ausp-fresh/` — a divergent, stale project snapshot committed into the repo
- **Where:** `nebula-ausp-fresh/**` (tracked per `git ls-files`).
- **What:** Version drift: root `0.9.21` vs fresh `0.0.0`; `three` ^0.164.1 vs ^0.177.0; `vite` ^7.0.6 vs ^6.3.5; `lil-gui` ^0.19.2 vs ^0.20.0; `gh-pages` dependency (root: devDependency). The fresh copy has a **different architecture**: `PARTICLE_STRIDE = 8` (size/age channels) vs 6, a different UI API (`createUI, initUI, updateUI`), no database/server, static `leaderboard-data.json` leaderboard, and an older N-body worker that actually uses `accelerations`. It doubles the maintenance surface, pollutes every search/grep, and misrepresents the project's true version.
- **Fix:** Remove it from the repo (or move to a separate branch/archive). If it is the intended "next" version, reconcile deliberately.

### H10. No hosting story for the API — CI deploys static only
- **Where:** `.github/workflows/deploy.yml` (builds `dist`, uploads to Pages), `package.json:13` (a second, competing `deploy` script), `server.js` (never deployed).
- **What:** The production site is static; `server.js` + `database.js` + `leaderboard.db` have no deployment target. The leaderboard feature is therefore non-functional in production even ignoring C3. The `deploy` script is also internally inconsistent: `npm version minor --no-git-tag-version` bumps without committing/tagging, then `git push --follow-tags` has no tags to push; CI does not run it.
- **Fix:** Decide the architecture (hosted API vs static-only), remove the duplicate deploy path, and make version bumping/committing coherent.

---

## 3. MEDIUM findings

### M1. Duplicate `GET /leaderboard` route + comment/route drift
- **Where:** `server.js:28-42` and `server.js:88-103` (byte-identical handlers; the second is dead — Express uses the first). `server.js:158` comments `GET /leaderboard/:id` but the route is `/leaderboard/score/:id`.
- **Fix:** Delete the duplicate; fix comments.

### M2. Dead database helpers; duplicated SQL in routes
- **Where:** `src/core/database.js:88-125` (`getScoreById`, `getScoresByGpu`, `getScoresByCpuCores` — exported, never imported). `server.js:70-75, 121-128, 142-149, 162-167` inline the same SQL.
- **What:** Two sources of truth for every query; the helpers are untested dead code.
- **Fix:** Routes should call the helpers; delete inlined SQL.

### M3. `initializeParticles()` never called
- **Where:** `src/main.js:168-201` (definition only; verified by grep).
- **What:** Vestigial bootstrap path (the worker seeds itself on `init`); its error handling and UI resets are unreachable.

### M4. Dead worker allocations and dead functions
- **Where:** `src/physics/physics.worker.js:33, 527` (`accelerations` — 6 MB at 500k particles, allocated, never read/written), `:32, 142, 154, 179, 251` (`masses` — written in seed/respawn, never used in any force computation), `:61-69` (`markConsumed` — never called; `consumeAndRespawn` duplicates its counter logic).
- **What:** ~8 MB of pure waste per session; misleading code suggesting per-particle mass/acceleration physics that does not exist.

### M5. Star twinkle effect is dead code
- **Where:** `src/components/scene.js:120-134` (`updateStars` reads `starGeometry.attributes.color`, but only `position` is ever set — `scene.js:88-91`), called every 100 ms from `src/main.js:1058-1062`.
- **What:** `colors` is always `null`; the twinkle never runs. Even if the attribute existed, `PointsMaterial` has no `vertexColors: true` (`scene.js:93-101`), so it would be ignored.

### M6. `physicsCpu` metric measures worker round-trip, not physics CPU
- **Where:** `src/main.js:557` (`performance.now() - stats.physicsCpu.lastTime`) with `lastTime` set at post time (`src/main.js:1096`).
- **What:** The interval spans message latency + worker step + main-thread work between post and reply (including render). The UI label "Physics CPU ms" and the benchmark's CPU stage are misnamed. `renderTime` (`src/main.js:996-998`) measures JS command submission, not GPU execution — also worth labeling honestly.

### M7. Fixed-timestep accumulator is a no-op
- **Where:** `src/main.js:978-983`.
- **What:** The `while (accumulator >= FIXED_TIMESTEP)` loop only decrements the accumulator; no physics is stepped (the worker self-times via `MAX_DT`). Dead, misleading code with a comment claiming fixed-interval physics.

### M8. `benchmarkStatusEl.innerHTML` rewritten every frame
- **Where:** `src/main.js:1043-1045` + `src/core/benchmark.js:496-510` (`getStatus()` returns HTML with a live timer).
- **What:** Full innerHTML parse + DOM rebuild 60×/s during a benchmark — avoidable GC churn and layout work in the hottest loop. Update a text node for the timer, or rebuild only on state change.

### M9. FPS metric broken on first frame; declared smoothing never used
- **Where:** `src/main.js:988-989` (`stats.fps.lastTime` starts at 0 → first-frame FPS ≈ 0), `src/main.js:37-43` (`smoothing: 0.9` fields declared, never referenced).
- **What:** A 0-FPS sample can enter benchmark metrics if timing aligns; the smoothing config is dead.

### M10. WebGPU detection misuses the API → silently always fails
- **Where:** `src/core/profiler.js:125-181`.
- **What:** `adapter.info` is not part of the WebGPU spec (the standard is `await adapter.requestAdapterInfo()`); `info.vendor`/`info.architecture` are `undefined`, so the block throws into the catch and WebGPU GPU detection never works — the code always falls back to WebGL. The ray-tracing feature names checked (`ray-tracing`, `ray-tracing-shader`, …) are speculative/non-standard. Hand-rolled WASM SIMD/threads byte arrays (`profiler.js:106, 114`) are fragile.
- **Fix:** Use `requestAdapterInfo()`; gate feature probes on actually-defined names; document detection accuracy.

### M11. `connection` field type inconsistency; nonsense hyperthreading heuristic
- **Where:** `src/core/profiler.js:22` (init `'Unknown'` string) vs `:65-71` (assigned an object); `:37-41` (`cpuHyperthreading = hardwareConcurrency > deviceMemory` — compares logical cores to GB of RAM, dimensionally meaningless, then logged as fact).

### M12. `Log.generateSessionId()` called twice → two different session IDs in one log
- **Where:** `src/core/log.js:18` (header) and `:61` (benchmark_start event).
- **What:** The downloaded log's header session ID never matches the event's — correlation breaks. Also `substr` is deprecated (`log.js:66`).

### M13. `MIN_SAMPLES_PER_STAGE = 60` invalidates runs on slow machines
- **Where:** `src/core/benchmark.js:22, 297-363`.
- **What:** A 10 s stage yields ~60 samples only at ≥6 FPS. Below that, every run is marked invalid → `finalScore = 0` → Submit enabled but rejected (H5). The benchmark penalizes exactly the low-end systems it claims to measure.

### M14. `ui.js` references DOM elements that never exist
- **Where:** `src/components/ui.js:135-136` (`spec-cpu`, `spec-gpu` — no such elements in any HTML).
- **What:** `ui.systemInfo.cpu/gpu` are permanently `null`; the legacy render path in `src/main.js:343-352` is dead.

### M15. Unused destructures, unused fields, dead template leftovers
- **Where:**
  - `src/main.js:32` — `gui` and `stars` destructured, never used.
  - `src/main.js:1293` — `_tempVector2` declared, never used (`_tempVector1`, `_tempSphere` are used).
  - `src/components/scene.js:31-34` — `anisotropyExt` fetched and discarded ("will set anisotropy … when created" — no textures are ever created).
  - `src/core/benchmark.js:66` — `this.physicsWorker = null` never assigned/used.
  - `src/main.js:1526` — jet `initialLifetime` written, never read.
  - `src/counter.js`, `src/javascript.svg` — Vite scaffold leftovers, never imported/referenced.
  - `public/leaderboard-data.json` — only the *fresh* copy's leaderboard uses it; root uses the API. Dead file (and it is git-tracked despite `.gitignore` listing it).
  - `public/NebulaLogo.png` (1.18 MB) — referenced only by README/docs, yet copied into every `dist` build; `public/screenshot.png` (1 MB) likewise unused by the app.
  - `server.js:3` — `import path from 'path'` never used.
  - `src/components/GodRaysShader.js:12` — imports `ConvolutionShader` and never uses it.

### M16. Orphaned shader modules
- **Where:** `src/components/GodRaysShader.js` (172 lines) and `src/components/ConvolutionShader.js` (71 lines).
- **What:** Neither is imported anywhere in the application (verified by grep). ~240 lines of dead source shipped in the bundle tree.

### M17. `FilmShader` grayscale uniform is not controllable
- **Where:** `src/components/FilmShader.js:26, 46` (`uniform bool grayscale`), `src/components/scene.js:79` (hard-set to `0`; no GUI control).
- **What:** Dead uniform path; also the uniform is declared `bool` but fed numbers (`1`/`0`) — works via Three's coercion but is fragile.

### M18. `VignetteShader` carries a large commented-out alternative implementation
- **Where:** `src/components/VignetteShader.js:46-53`. Dead comment code; decide or delete.

### M19. Per-frame allocations in the hot path despite GC-avoidance comments
- **Where:** `src/main.js:1332-1335` (`new THREE.Frustum()` + `new THREE.Matrix4()` every frame, directly under a "Reusable vectors to reduce garbage collection" banner), `src/physics/physics.worker.js:463-466` (`noise` closure redefined per particle per step), `:500-501` (`getEventHorizonRadius()` — `cbrt` — recomputed per particle instead of hoisted).

### M20. `MAX_PARTICLES = 500000` massively over-allocated
- **Where:** `src/main.js:13, 495-500, 956`; UI slider max is 150 000 (`src/components/ui.js:34`), benchmark hard cap is 120 000 (`src/core/benchmark.js:400`).
- **What:** The worker allocates a 12 MB position buffer + 6 MB dead `accelerations` + 2 MB `masses` for a count the UI can never reach. `visiblePositions/Colors/Velocities` (`src/main.js:82-85`) are sized for 100 000 while the effective render cap is 80 000 (`RENDER_MAX_PARTICLES`, `src/main.js:1327`).

### M21. No cleanup/teardown anywhere
- **Where:** whole app. `physicsWorker` is never `terminate()`d; geometries/materials/render targets are never `dispose()`d; no `pagehide`/`beforeunload` handling. Fine for a single-page unload in practice, but there is no lifecycle discipline, and the dead `starRenderer` context (H6) makes it worse.

### M22. `mainGui.show(mainGui._hidden)` — private lil-gui internals
- **Where:** `src/main.js:578-580`.
- **What:** Reads lil-gui's private `_hidden` field; breaks silently on library updates. lil-gui has no public toggle — track visibility manually and call `show()`/`hide()` explicitly.

### M23. `alert()` for user-facing errors
- **Where:** `src/main.js:421, 523, 592`. Blocking, unstyled, mobile-hostile. Use the existing modal/toast system.

### M24. Benchmark async chain is fire-and-forget → unhandled rejections
- **Where:** `src/core/benchmark.js:329, 356, 386, 405, 414` (`this.runCpuTest()` etc. called without `await`/`.catch`).
- **What:** Any rejection inside the stage chain (e.g. worker sync failure per C5) becomes an unhandled promise rejection with no user feedback.

### M25. `calculateTrimmedMean` spreads arrays into `Math.min/max` elsewhere
- **Where:** `src/core/log.js:133-134` (`Math.min(...metricsArray)`).
- **What:** Stack-overflow risk on large arrays. Current stage sizes (~600 samples) are safe, but the pattern is fragile; use a reduce.

### M26. `log.js` download revokes the object URL synchronously
- **Where:** `src/core/log.js:206-218`.
- **What:** `URL.revokeObjectURL(url)` immediately after `a.click()` can cancel the download in some browsers (notably Firefox); defer revocation.

### M27. Event-horizon radius can exceed the visible accretion disk
- **Where:** `src/physics/physics.worker.js:51-53` (`500 * cbrt(mass/5e6)`; at `MAX_BH_MASS = 1e8` → ≈1357) vs disk geometry inner/outer 120–400 (`src/components/scene.js:170`).
- **What:** At high BH mass, particles are "consumed" far outside the rendered disk — material vanishes in empty space. Visual/physical inconsistency.

### M28. `physicsQuality` semantics vs UI copy
- **Where:** `src/components/ui.js:39-44` ("Extreme (Collisions)", tooltip "Adds particle collisions") vs `src/physics/physics.worker.js:594-606` ('extreme' = neighbor-field intensity 0.9 + turbulence 0.15 — **no collision detection exists**).
- **What:** Misleading product copy; users are promised a physics feature that does not exist.

### M29. "Consumed" metric is per-step, not cumulative
- **Where:** `src/physics/physics.worker.js:591` (`consumedParticles = 0` every message) vs UI label "Consumed:" (`src/components/ui.js:85-87`) implying a running total.

### M30. Jet particle system: 8 000 objects, 1 500 used
- **Where:** `src/components/scene.js:11, 209` (`JET_PARTICLE_COUNT = 8000`), `src/main.js:1518-1551` (`MAX_JET_PARTICLES = min(len, 1500)`; `visibleJetParticles` always equals the cap, so `setDrawRange` is constant).
- **What:** 6 500 dead particle objects (each holding a `Vector3`) allocated and never touched; `visibleJetParticles` is a pointless variable.

### M31. Git hygiene inconsistencies
- **Where:** `git ls-files` vs `.gitignore`.
- **What:** `dist/screenshot.png` and `public/leaderboard-data.json` are **tracked** despite `.gitignore` listing `dist` and `leaderboard-data.json` (ignore rules do not untrack already-committed files). `leaderboard.db` is correctly untracked. Large binaries (`NebulaLogo.png` 1.18 MB, `screenshot.png` 1 MB) live in the repo. Root `package.json` `name` is `"nebula-ausp-fresh"` — the project is literally named after the scaffold snapshot (H9).

### M32. `vite.config.js` — COOP/COEP only in dev; base hardcoded; fonts blocked by COEP
- **Where:** `vite.config.js:5, 14-19`; `index.html:7`, `leaderboard.html:8`.
- **What:**
  - `Cross-Origin-Embedder-Policy: require-corp` is set only under `server` (dev). If SharedArrayBuffer/WASM-threads are ever enabled (the phantom "Phase 3", M34), production/preview will lack the headers; `preview` has no headers block at all.
  - Under dev COEP, the cross-origin Google Fonts `<link>` (no CORP/CORS) is blocked → fonts silently fail in development.
  - `base: '/nebula-ausp/'` is hardcoded; any repo rename breaks the build silently.

### M33. Server robustness gaps
- **Where:** `server.js` throughout.
- **What:**
  - `db` is a module-level variable assigned in `init()`; routes would throw if ever hit before init (currently safe because `listen` follows `init`, but the pattern is fragile).
  - `parseInt(req.params.cores)` / `parseInt(req.params.id)` → `NaN` is bound to SQLite → driver error → 500 instead of 400 (`server.js:140, 161`).
  - No `process.env.PORT`, no graceful shutdown, no `db.close()`, no compression, no request logging, no `helmet`.
  - Rank via `ROW_NUMBER()` over the full table per insert (`server.js:70-75`) is O(n log n) per submission — fine at current scale, ties are nondeterministic.
  - `score` is validated only as finite & > 0; fractional scores (0.5) pass and land in an `INTEGER` column with REAL affinity — type drift in the data.
  - `system.*` fields are not type-validated (an object for `gpu` reaches the driver and 500s).

### M34. `RUST_SETUP.md` documents a nonexistent "Phase 3" Rust/WASM engine
- **Where:** `RUST_SETUP.md` (entire file); no Rust tooling, no `.rs`/wasm artifacts, no benchmark stage referencing WASM physics anywhere.
- **What:** Phantom documentation; `profiler.js:138, 157` even comments "Phase 3" feature probes. Either build it or remove the docs and comments to stop misleading contributors.

### M35. Magic constants duplicated across files
- **Where:** stride `6` (`src/main.js:12` `PARTICLE_STRIDE` vs `src/physics/physics.worker.js:7` `STRIDE`); consumed sentinel `99998/99999` (`src/main.js:1365` vs `physics.worker.js:58, 62, 148`); `readyForBenchmark` threshold `5000` (`src/main.js:566`); `DEBUG_LEADERBOARD` triplicated (`src/main.js:17`, `server.js:6`, `src/leaderboard.js:1`) with no shared config.
- **What:** Any tuning change requires coordinated edits in multiple files with no compiler/test protection.

---

## 4. LOW findings

- **L1.** `src/leaderboard.js:5` fetches only the default top-10; the "View Full Leaderboard" page has no pagination/limit control despite the server supporting up to 100.
- **L2.** `leaderboard.html:5` — broken favicon `/nebula-ausp/vite.svg` (exists only in `nebula-ausp-fresh/public/`); `index.html` has no favicon link at all (implicit `/favicon.ico` 404). See anomalies A4.
- **L3.** `leaderboard.html:32` — trailing whitespace after `</html>`.
- **L4.** `src/style.css` defines `.log-message*` styles, but `src/main.js:707` emits `log-entry log-${level}` classes — **no `.log-entry`, `.log-info`, `.log-warn`, `.log-danger`, `.log-success` styles exist**, so benchmark log entries render unstyled.
- **L5.** `src/main.js:209` — `renderSystemInfo(systemCapabilities, ui, log)` parameters shadow the module-level `systemCapabilities`, `ui`, `log` globals; works, but invites bugs.
- **L6.** `src/components/scene.js:22, 44` — `setPixelRatio(window.devicePixelRatio)` unclamped (3×/4× displays pay full cost); never updated on monitor change.
- **L7.** `src/components/scene.js:215-221` — nebula count hardcoded as `3` in colors/speeds/scales arrays and the loop; should be derived.
- **L8.** `src/core/log.js:73-76` — `if (stage.avgFps)` skips legitimate `0` values (falsy check on numbers).
- **L9.** `src/core/profiler.js:92-98` — UA fallback regex mishandles Safari (`Version/…` token) and modern Firefox formats; `browserVersion` can be wrong.
- **L10.** `src/main.js:9` — `import packageJson from '../package.json'` bundles the full manifest (including dependency list) into the client bundle; minor info leak, use only `version` via a build-time define.
- **L11.** `src/main.js:543-553` — `'initialized'` calls `renderLoop()` with no guard; a duplicate `initialized` message would start a second rAF loop.
- **L12.** `src/core/benchmark.js:24-30` — `calculateTrimmedMean` silently falls back to a plain mean below 20 samples; document or unify.
- **L13.** Naming inconsistency: `logFunc` (main.js) vs `logMessage` (benchmark.js) for the same concept; `stats`/`metrics`/`results` triplicity across files.
- **L14.** `src/components/ui.js:48` — BH-mass HTML attributes (50000–1000000) are immediately overwritten by `main.js:817-819`; the HTML is misleading (see H7).
- **L15.** `src/physics/physics.worker.js:259-264` — stray leading-space indentation on `getAccretionBias`/`integrateSimple` block; inconsistent formatting.
- **L16.** `index.html` — no `<meta name="description">`, no theme-color, external font without `preconnect`.

---

## 5. Architecture & API design notes

1. **Sync protocol is ad-hoc.** `stateChanged` flag + single `resolveStateUpdate` slot + piggy-backed messages is a hand-rolled RPC with no ids, no timeouts, and a shared resolver (C5). A request/response protocol with correlation ids would fix C5, M24, and the reset/benchmark race in one stroke.
2. **No shared constants module.** Stride, sentinel, thresholds, and debug flags are duplicated (M35). A `src/core/constants.js` would make tuning safe.
3. **`createScene` return contract is under-specified.** The benchmark needs nebula meshes and individual passes; neither is exposed (C2). The return object should include what consumers actually need, with types documented.
4. **Benchmark ↔ simulation coupling is via callbacks with hidden state.** `onBenchmarkStateChange` mutates `simState` and resolves worker sync; ownership of particle count/mass/quality is split across `simState`, `BenchmarkController.currentParticleCount`, and the worker's `currentParticleCount` — three sources of truth that can diverge (H7, H8).
5. **Client/server validation is asymmetric.** The server trusts nothing about `system` field types, name content, or score integrality (M33); the client trusts server ranks and does no input sanitation for display (C1). A shared JSON-schema (or zod) module used by both would close most of the gap.
6. **No tests, no lint, no CI checks.** `deploy.yml` runs install+build only; there is no test suite, no ESLint/Prettier config, no type checking. For a project whose headline feature is *measurement*, having zero automated verification of the measurement code is itself a quality risk.

---

## 6. Recommended remediation order

1. **C1** (escape/validate leaderboard rendering + server-side name validation + CSP) — security.
2. **C3 + H1 + H2** (configurable API base, CORS allow-list, rate limiting, limit clamping) — security/production correctness.
3. **C2 + H3 + M13 + H4/H5** (fix stage isolation, search floor, invalid-run handling) — benchmark validity.
4. **C4 + C5 + M24** (worker error path, resolver protocol with timeouts) — stability.
5. **H6, H7, H8, M4, M5, M15, M16, H9** (dead code removal, slider mapping, ghost particles) — correctness + maintainability.
6. **M31–M35** (git hygiene, vite config, server robustness, docs, shared constants) — hygiene.
7. Add ESLint + a smoke test suite (worker ping-pong, benchmark state machine, server routes) before further feature work.

---

*End of report. Discrete anomaly list: `work/audit/anomalies.md`.*
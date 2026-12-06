# Nebula AUSP — Performance Audit

- **Auditor:** Security & Performance Audit Specialist (general agent)
- **Date:** 2026-12-06
- **Scope:** Rendering pipeline (`src/components/scene.js`, particle shaders in `src/main.js`), physics worker (`src/physics/physics.worker.js`), particle memory system (`src/main.js`), SQLite layer (`src/core/database.js`, `server.js`), Vite build (`vite.config.js`, `package.json`, `dist/`), UI/DOM update path (`src/main.js` animate loop, `src/components/ui.js`, perf graphs), and API response/caching (`server.js`).
- **Method:** Full read of every hot-path source file; quantitative memory/compute budgeting from constants; bundle inspection of `dist/assets/`; cross-reference with prior `work/audit/code_quality_report.md` (perf-adjacent findings C2, H6, H8, M4, M19, M20, M30 are re-graded here through a performance lens).
- **Companion file:** `work/audit/security_audit.md`.

---

## 0. Executive summary

The rendering and physics code shows **genuine performance engineering** — buffer ping-pong with transferables (zero-copy), instanced particles, distance/frustum LOD culling, ring-buffer perf graphs, debounced slider, and off-main-thread physics. These are real strengths and should be preserved.

However, there are **structural throughput ceilings and waste** that cap achievable FPS and inflate memory:

1. **Physics and rendering are strictly serialized**, not parallelized. The single buffer ping-pongs main→worker→main, so the worker idles while the main thread renders and vice-versa. Frame time ≈ render + physics, roughly **halving** effective throughput versus an overlap design. (SharedArrayBuffer would fix this but is unavailable on GitHub Pages — see §2.)
2. **`MAX_PARTICLES = 500000` is massively over-allocated** — ~20 MB of worker buffers + ~44 MB of GPU instanced attributes for a count the UI (max 150 000) and benchmark (hard cap 120 000) can never reach. ~8 MB of that worker allocation (`accelerations`, `masses`) is **dead** (allocated, never read in any force computation).
3. **Post-processing is expensive and never isolated.** UnrealBloomPass + film + vignette ≈ 13 full-screen passes/frame; 3 nebula spheres run 3D simplex noise per pixel; `antialias: true` on the renderer is **wasted** because EffectComposer bypasses the canvas MSAA; `setPixelRatio(devicePixelRatio)` is **unclamped** (4× fill-rate cost on hi-dpi).
4. **The animate loop does avoidable DOM/canvas work every frame** — `benchmarkStatusEl.innerHTML` rewritten 60×/s, 6+ metric `textContent` writes, two 240-point perf-graph canvases fully redrawn, plus per-frame `THREE.Frustum`/`Matrix4` allocations directly under a "reduce GC" banner.
5. **The main bundle is 576 KB raw / ~149 KB gzip** with Three.js inlined and no vendor chunk splitting; 1.18 MB + 1 MB of unused images are copied into every deploy.
6. **SQLite uses `ROW_NUMBER()` window functions over the full table per query and per insert**, no WAL mode, and an unauthenticated/uncached full-scan stats endpoint — fine at current scale, but O(n log n) per submission and a DoS surface as the table grows.

Findings are graded **CRITICAL / HIGH / MEDIUM / LOW** with `file:line` evidence and quantified budgets where possible. A prioritized optimization roadmap closes the report.

---

## 1. Three.js rendering pipeline

### P-C1. Physics/render serialization caps throughput (architectural)
- **Where:** `src/main.js:1074-1098` (main thread hands the buffer back to the worker *after* `composer.render`), `src/physics/physics.worker.js:609-614` (worker hands the buffer back *after* the physics step).
- **What:** The worker owns the buffer only while computing physics; the main thread owns it only while rendering. They **never overlap**. Per frame: worker physics step → transfer → main-thread culling + render → transfer back. Total frame time ≈ `T_physics + T_render`, not `max(T_physics, T_render)`.
- **Quantification:** at a typical 60 FPS target with, say, 8 ms render and 6 ms physics, the serialized loop needs ~14 ms of the 16.7 ms budget — leaving little headroom and causing dropped frames well before either subsystem is individually saturated. A design where physics and render overlap would nearly double the usable budget.
- **Constraint:** true overlap needs `SharedArrayBuffer` (both threads touching one buffer), which requires COOP/COEP headers. `vite.config.js:14-19` sets those **only in dev** (`server.headers`); GitHub Pages (production) cannot set custom headers, so SAB is **not viable in the deployed artifact**. The transferable ping-pong is therefore a reasonable *forced* choice for Pages — but it should be a documented, deliberate trade-off, and the physics step should be made cheaper (§2) to shrink the serialized cost.
- **Fix options:** (a) reduce `T_physics` (§2) so serialization hurts less; (b) double-buffer with two ArrayBuffer pairs so the worker can step frame N+1 while main renders frame N (still transferable, modest overlap); (c) if a hosted API/origin with headers becomes available, move to SAB + a compute overlap. Option (b) is the highest-value, deployment-safe improvement.

### P-H1. `antialias: true` is wasted under EffectComposer
- **Where:** `src/components/scene.js:17-21` (`new THREE.WebGLRenderer({ antialias: true, … })`), `src/components/scene.js:58-68` (EffectComposer chain).
- **What:** When rendering through `EffectComposer`, `RenderPass` draws the scene into the composer's `WebGLRenderTarget`, **not** the canvas default framebuffer. The renderer's MSAA (`antialias: true`) applies only to the default framebuffer, so it is **never used** — yet it still allocates a multisampled default framebuffer and costs memory/bandwidth. The final screen-space quad copy through the composer gets no benefit from canvas MSAA.
- **Fix:** either drop `antialias: true` (saves the unused MSAA framebuffer), or enable MSAA on the composer's render target (`composer.renderTarget1.samples = 4` / pass a multisampled RT) if real AA is wanted. Current state = cost with zero visual benefit.

### P-H2. Unclamped `devicePixelRatio` → quadratic fill-rate cost on hi-dpi
- **Where:** `src/components/scene.js:22` (`renderer.setPixelRatio(window.devicePixelRatio)`), `:44` (same on the dead `starRenderer`).
- **What:** On a 2× (Retina) or 3×/4× (phone/4K) display, the drawing buffer is 4×–16× the CSS pixel count. Combined with the heavy post-processing chain (§P-H3) and 3 nebula noise shaders (§P-H4), fill-rate becomes the bottleneck on exactly the high-DPI devices that most need headroom. `devicePixelRatio` is never re-read on monitor change, and there is no adaptive downgrade under load.
- **Fix:** clamp to `Math.min(devicePixelRatio, 2)` (or 1.5); optionally adapt dynamically (drop pixel ratio when FPS < threshold). This is one of the cheapest, highest-impact wins.

### P-H3. Post-processing chain ≈ 13 full-screen passes/frame, never isolated
- **Where:** `src/components/scene.js:58-68` (RenderPass → UnrealBloomPass → film ShaderPass → vignette ShaderPass).
- **What:** `UnrealBloomPass` builds a 5-level mip chain with separable horizontal+vertical blur per level (~10+ passes) plus composite; film and vignette add 2 more; RenderPass 1. That is ~13 full-screen passes every frame, each reading/writing a render target. On hi-dpi (§P-H2) this dominates GPU time. The benchmark's attempt to disable post-processing for the "CPU" stage is a **no-op** (`composer.enabled` is not a real property; prior audit C2/A7), so the cost is never isolated or measured away.
- **Fix:** (a) make the benchmark actually toggle individual passes (`bloomPass.enabled = false`, etc.) so stage isolation is real; (b) consider lowering bloom resolution / mip count on weak GPUs; (c) allow users to disable bloom/film/vignette (the GUI exposes strength but not enable/disable).

### P-H4. Three nebula spheres run 3D simplex noise per pixel, full-screen
- **Where:** `src/components/scene.js:214-310` (3 `ShaderMaterial` spheres, radii 20000/15000/10000, `BackSide`, additive, each fragment shader computes `snoise(vWorldPosition * uScale + uTime * uSpeed)` — a full 3D simplex noise per pixel).
- **What:** These are huge background spheres covering most of the screen. Three layers of per-pixel 3D simplex noise + `pow(noise, 3.0)` is significant fragment-shader cost, compounded by additive blending (overdraw) and hi-dpi (§P-H2). `uTime` is updated every frame (`src/main.js:1048`), so the noise animates continuously — the cost is paid every frame, not cached.
- **Fix:** (a) reduce to 1–2 nebula layers; (b) render nebulae to a low-res texture and upscale, or bake/animate less frequently; (c) lower the noise octaves/precision; (d) skip nebula rendering when they're off-screen or during the benchmark CPU stage (once §P-H3 isolation is real).

### P-M1. Particle geometry is 20 triangles each — billboard/points would be ~10× cheaper
- **Where:** `src/main.js:493` (`new THREE.IcosahedronGeometry(5, 0)` — detail 0 = 20 faces), instanced up to `RENDER_MAX_PARTICLES = 80000` (`src/main.js:1327`).
- **What:** Each particle is a 20-triangle icosahedron. At 80 000 visible instances that is **1.6 million triangles/frame**, plus additive blending with `depthWrite: false` (overdraw, no early-z). For "particles", a billboard quad (2 tris) or `gl.POINTS` would cut geometry ~10×. The current shader does motion-blur vertex displacement and per-particle color/velocity, which a billboard can preserve (stretch along velocity in the vertex shader) — the icosahedron's 3D shape is largely invisible at particle scale anyway.
- **Mitigations already present (preserve):** `discard` for `alpha < 0.01` (`src/main.js:482`), distance-based alpha fade (`:478`), LOD downsampling (`i % 5` / `i % 2`, `:1378-1382`), frustum culling (`:1384-1388`), max-distance cull (`:1373`). These are good; the geometry choice is the remaining lever.
- **Fix:** switch to an instanced billboard quad or points sprite; keep the velocity-stretch and color logic in the shader.

### P-M2. Dead second WebGL context (`starRenderer`)
- **Where:** `src/components/scene.js:37-50`.
- **What:** A full `WebGLRenderer` (antialias, alpha, sized to window, styled `position: fixed; z-index: -2`) is created, then **never rendered to, never appended to the DOM, never returned, never disposed**. It consumes one of the browser's limited WebGL contexts (~8–16) and a full set of framebuffers at `devicePixelRatio` resolution for nothing. Stars actually render in the main scene (`scene.js:103-105`). This is pure waste (prior audit H6/A14; re-graded here for the GPU-memory/context cost).
- **Fix:** delete it. If a separate star layer is truly wanted, implement deliberately and dispose on teardown.

### P-M3. Ghost particles: `instanceMatrix.count` never shrinks → wasted draw calls
- **Where:** `src/main.js:1479` (`particleInstances.count = Math.max(particleInstances.count || 0, visibleParticles)`).
- **What:** The instance count only ever grows. When the visible set shrinks (particle-count reduction, camera move, culling), instances beyond the new visible set keep **stale** matrices/colors and keep rendering — leftover particles at old positions. This is both a correctness bug (prior H8/A17) and a **performance** bug: the GPU draws instances that should be culled, and the per-frame update cap (`MAX_VISIBLE_UPDATES_PER_FRAME = 50000`, `src/main.js:20`) means instances 50 000+ are drawn with transforms from up to N frames ago.
- **Fix:** track the last rendered count and shrink `count` deliberately (or fade out); align the update cap with the render cap.

### P-L1. Per-frame `THREE.Frustum` + `THREE.Matrix4` allocations under a "reduce GC" banner
- **Where:** `src/main.js:1331-1335` (`const frustum = new THREE.Frustum(); const projScreenMatrix = new THREE.Matrix4();` every frame), directly beneath the comment "Reusable vectors to reduce garbage collection" (`:1291`). `_tempVector1`/`_tempSphere`/`_tempColor`/`_tempObject` **are** correctly hoisted (`:205-206, 1292-1294`), but the frustum/matrix are not. `_tempVector2` (`:1293`) is declared and never used.
- **What:** Two heap allocations per frame → GC pressure in the hottest loop. Minor individually, but it's exactly the churn the surrounding code tries to avoid, and it's trivially fixable.
- **Fix:** hoist `frustum` and `projScreenMatrix` to module scope (reuse via `.copy()`/`.multiplyMatrices()`); delete `_tempVector2`.

### P-L2. Star twinkle update is dead code (wasted per-100ms call)
- **Where:** `src/components/scene.js:120-134` (`updateStars` reads `starGeometry.attributes.color`), but only `position` is ever set (`:88-91`); called every 100 ms from `src/main.js:1058-1062`.
- **What:** `colors` is always `null`, so the twinkle loop never runs; the 100 ms timer + function call is pure overhead. `PointsMaterial` also lacks `vertexColors: true` (`:93-101`), so even a color attribute would be ignored.
- **Fix:** remove the timer/call, or implement the twinkle properly (add the color attribute + `vertexColors`).

### P-I1. Rendering strengths to preserve
- InstancedMesh with `DynamicDrawUsage` instance matrix (`src/main.js:500-501`).
- Pre-allocated `visiblePositions/Colors/Velocities` Float32Arrays sized to `MAX_VISIBLE_PARTICLES = 100000` (`src/main.js:82-85`) — no per-frame heap churn for the visible-particle staging buffer.
- Distance-squared checks (no `sqrt` where avoidable), squared-distance LOD thresholds, frustum + max-distance culling (`src/main.js:1337-1388`).
- `renderOrder` discipline (stars −10, jets 5, particles 10) to minimize state changes.
- Stars/jets use `onBeforeRender`/`onAfterRender` polygon-offset toggles rather than persistent state changes.
- Perf-graph ring buffers (`PERF_GRAPH_HISTORY = 240`, `src/main.js:55-66`) avoid reallocation; EMA smoothing avoids jitter.

---

## 2. Web Worker physics computation

### P-C2. `MAX_PARTICLES = 500000` over-allocation (~20 MB worker buffers, mostly unreachable)
- **Where:** `src/main.js:13` (`MAX_PARTICLES = 500000`), `:956` (`postMessage({ type: 'init', maxParticles: MAX_PARTICLES })`), `src/physics/physics.worker.js:522-527`.
- **Quantified budget (worker, at 500 000):**
  - position buffer: `500000 × 6 × 4 B = 12 MB` (`physics.worker.js:524`)
  - `masses`: `500000 × 4 B = 2 MB` (`:526`) — **written in seed/respawn, never read in any force computation** (dead)
  - `accelerations`: `500000 × 3 × 4 B = 6 MB` (`:527`) — **allocated, never read/written** (dead)
  - **Total ≈ 20 MB**, of which **8 MB is pure waste**.
- **Reachability:** UI slider max is 150 000 (`src/components/ui.js:34`), benchmark hard cap is 120 000 (`src/core/benchmark.js:400`). The 500 000 ceiling is **never exercised**; the worker allocates for 4× the maximum useful count.
- **Fix:** set `MAX_PARTICLES` to the real ceiling (e.g. 150 000, or 120 000 to match the benchmark cap); delete the dead `accelerations` and unused `masses` arrays (−8 MB). This alone frees ~12 MB and shrinks the per-frame transfer buffer (12 MB → ~3.6 MB at 150k), reducing ping-pong transfer cost (§P-C1).

### P-H5. `integrateNeighborField` is O(n × 72) — heavy at high counts
- **Where:** `src/physics/physics.worker.js:369-516` (`complex`/`extreme` quality). Neighbor sampling: `step = max(1, floor(total / 72))` (`:374-375`), so each particle samples ~72 neighbors (`:437-459`).
- **Quantification:** at the benchmark cap of 120 000 particles, that is **~8.6 million neighbor distance-checks per physics step**. At a 30–60 Hz step rate this is 260–520 million checks/second in single-threaded JS — a hard ceiling on `complex`/`extreme` quality at high particle counts. The serialized design (§P-C1) means this cost is added directly to frame time.
- **What helps:** the sparse sampling (72 neighbors, not all-pairs) is a deliberate and reasonable approximation; `isActive` early-continue skips consumed particles; speed/dt clamping (`MAX_DT = 1/30`, `:19, 589`) keeps steps bounded.
- **Fix options:** (a) reduce `targetSamples` (72 → 32–48) for a smaller accuracy/speed trade; (b) spatial hashing/grid to make neighbor queries O(1) amortized instead of strided sampling; (c) cap `complex`/`extreme` particle counts lower than `simple`; (d) move to WASM (the phantom "Phase 3" — prior M34) *if* ever actually built. Note the UI promises "Extreme (Collisions)" (`ui.js:39-44`) but **no collision detection exists** (`physics.worker.js:594-606` is just neighbor intensity + turbulence) — a correctness issue more than perf, but it means the most expensive mode delivers the least real physics.

### P-M4. `getEventHorizonRadius()` (cbrt) recomputed per particle in the neighbor field
- **Where:** `src/physics/physics.worker.js:500-501` (inside the per-particle loop of `integrateNeighborField`), vs `:278-279` (correctly hoisted in `integrateSimple`).
- **What:** `R_EVENT_HORIZON_BASE * Math.cbrt(bhMass / BASE_BH_MASS)` involves a `cbrt` + division, recomputed for **every particle every step** in the neighbor-field path. `bhMass` only changes on state updates, so this is loop-invariant work done O(n) times. Inconsistent with `integrateSimple`, which hoists `rH`/`rH2` out of the loop (`:278-279`).
- **Fix:** hoist `rH`/`rH2` above the loop in `integrateNeighborField` (they're already computed per-step-able since `bhMass` is constant within a step).

### P-M5. `noise` closure redefined per particle per step (turbulence path)
- **Where:** `src/physics/physics.worker.js:462-471` (`const noise = (seed) => {…}` declared inside the per-particle loop, only when `turbulence > 0`, i.e. `extreme` mode).
- **What:** A closure is allocated for **every particle every step** in `extreme` mode. At 120 000 particles × 30 steps/s that's 3.6 M closure allocations/second → GC pressure in the worker. The function body is loop-invariant.
- **Fix:** hoist the `noise` function above the particle loop (or inline it); it doesn't capture per-particle state.

### P-M6. No worker error reporting / liveness channel is the only loop driver
- **Where:** `src/physics/physics.worker.js:518-615` (no try/catch, no `postMessage` of errors), `src/main.js:506-575` (handles a `'worker_error'` type the worker never sends; no `physicsWorker.onerror`).
- **What:** Any uncaught worker exception detaches the buffer ping-pong forever → `animate()` early-returns (`src/main.js:971-973`) → silent permanent freeze (prior C4/A10). From a *performance-reliability* standpoint, this is the worst failure mode: the app appears to hang with no diagnostics, and the only "recovery" is a page reload. It also means perf regressions caused by worker crashes are invisible.
- **Fix:** wrap the worker `onmessage` body in try/catch and post `{ type: 'worker_error', error }`; set `physicsWorker.onerror` in main; surface an in-page error and stop/restart the loop deliberately.

### P-I2. Physics strengths to preserve
- Transferable `ArrayBuffer` ping-pong (`physics.worker.js:532, 609-614`; `src/main.js:1098`) — zero-copy handoff, no structured-clone cost on the 12 MB buffer.
- `MAX_DT` clamp (`:19, 586-589`) keeps steps stable under frame-time spikes (slow-mo instead of explosion).
- Speed clamping (`MAX_SPEED`, `:16, 240-243, 341-345, 488-492`) and damping (`DAMPING = 0.999`) prevent runaway energies.
- Softened gravity (`R_SOFT`, `:12, 301-302`) avoids singularity blowups.
- Sparse neighbor sampling (§P-H5) is a reasonable approximation, not naive O(n²).
- Off-main-thread physics keeps rendering responsive.

---

## 3. Memory usage patterns (particle system)

### P-H6. GPU instanced-attribute budget at the configured ceiling
- **Where:** `src/main.js:495-500` (`MAX_PARTICLES = 500000` drives all three instanced buffers).
- **Quantified GPU budget (at 500 000):**
  - `instanceMatrix`: `500000 × 16 × 4 B = 32 MB` (InstancedMesh internal)
  - `instanceColor`: `500000 × 3 × 4 B = 6 MB` (`:495`)
  - `instanceVelocity`: `500000 × 3 × 4 B = 6 MB` (`:496`)
  - **Total ≈ 44 MB of GPU buffers**, uploaded/kept resident.
- **Reachability:** effective render cap is 80 000 (`RENDER_MAX_PARTICLES`, `src/main.js:1327`); UI max 150 000. So ~44 MB is allocated for counts 5.5×–6× above anything ever drawn. The `visiblePositions/Colors/Velocities` staging arrays are sized for 100 000 (`src/main.js:82-85`, ≈ 3.6 MB) while the render cap is 80 000 — another (smaller) over-allocation.
- **Fix:** size instanced buffers to the real render cap (80 000–150 000), not 500 000. At 150 000: matrix 9.6 MB + color/velocity 1.8 MB each ≈ **13 MB** (−31 MB). Align `MAX_VISIBLE_PARTICLES` (100 000) with `RENDER_MAX_PARTICLES` (80 000).

### P-M7. Dead worker allocations (overlap with §P-C2)
- **Where:** `src/physics/physics.worker.js:33, 527` (`accelerations` — 6 MB, never used), `:32, 142, 154, 179, 251` (`masses` — 2 MB, written but never read in forces), `:61-69` (`markConsumed` — never called; `consumeAndRespawn` `:254-257` duplicates its counter logic).
- **What:** ~8 MB of pure waste per session (prior M4/A18). Misleading: suggests per-particle mass/acceleration physics that does not exist.
- **Fix:** delete both arrays and `markConsumed`.

### P-M8. Jet system: 8 000 objects allocated, 1 500 used
- **Where:** `src/components/scene.js:11, 209` (`JET_PARTICLE_COUNT = 8000`, each holding a `Vector3`), `src/main.js:1518-1551` (`MAX_JET_PARTICLES = min(len, 1500)`).
- **What:** 6 500 dead jet-particle objects (each with a `Vector3` ≈ 24 B + object overhead) are allocated and never touched. `visibleJetParticles` always equals the cap, so `setDrawRange(0, visibleJetParticles)` (`:1551`) is constant — a pointless variable.
- **Fix:** allocate 1 500 (or make the cap the allocation size); drop `visibleJetParticles`.

### P-M9. No cleanup/teardown anywhere
- **Where:** whole app. `physicsWorker` is never `terminate()`d; geometries/materials/render targets are never `dispose()`d; no `pagehide`/`beforeunload` handling; the dead `starRenderer` context (§P-M2) is never released.
- **What:** Fine for a single-page unload in practice (the OS reclaims GPU/CPU on tab close), but there is no lifecycle discipline. If the app is ever embedded, navigated within, or run in a SPA shell, the missing disposal leaks contexts and buffers. Combined with the dead second WebGL context, it worsens context-pressure risk.
- **Fix:** add a teardown path (`worker.terminate()`, `geometry.dispose()`, `material.dispose()`, `renderer.dispose()`, `composer` RT disposal) on `pagehide`; delete `starRenderer`.

### P-I3. Memory strengths to preserve
- Pre-allocated staging arrays (§P-I1) — the visible-particle path does **not** allocate per frame.
- Ring-buffer perf history (no growth).
- Transferable buffers (no clone copies).
- `DynamicDrawUsage` hints the driver correctly for per-frame matrix updates.

---

## 4. Database query performance (SQLite)

### P-H7. `ROW_NUMBER()` window function over the full table per query and per insert
- **Where:** `server.js:70-75` (rank lookup after **every** insert), `:121-128` (`/gpu/:gpu`), `:142-149` (`/cpu/:cores`), `:162-167` (`/score/:id`); `src/core/database.js:76-82` (`getTopScores`), `:88-125` (helpers).
- **What:** Every leaderboard query computes `ROW_NUMBER() OVER (ORDER BY score DESC)` across the **entire** `scores` table before `LIMIT` is applied. SQLite can use the `idx_scores_score` index (`database.js:39`) to avoid a full sort, but the window function still materializes ranks incrementally over all rows the planner touches; the POST handler re-runs a `ROW_NUMBER` query on every insert purely to report the new row's rank. This is **O(n log n) per submission** and O(n) per read.
- **Scale note:** fine at current scale (table is small — `leaderboard.db` is 28 KB). It becomes a latency/DoS concern as the table grows, especially unauthenticated (§security S-H1).
- **Fix:** (a) compute rank cheaply — `SELECT COUNT(*) + 1 FROM scores WHERE score > (new score)` is O(log n) with the score index and avoids the window function; (b) cache/memoize the ranked top-N (it changes only on insert); (c) drop `ROW_NUMBER` from read paths that only need top-N (rank can be derived from position in the ordered result).

### P-M10. No WAL mode → write contention and slower concurrent reads
- **Where:** `src/core/database.js:13-16` (`open({ filename, driver })` — default journal mode is `delete`/rollback journal).
- **What:** Default SQLite journal mode blocks readers during writes and fsyncs more aggressively. For a leaderboard with concurrent submits + reads, **WAL mode** (`PRAGMA journal_mode=WAL`) allows readers to proceed during writes and materially improves throughput. No `PRAGMA synchronous`/`cache_size` tuning is set either.
- **Fix:** on init, `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;` (and optionally `cache_size`). Single-digit-ms change, real concurrency win.

### P-M11. `getStatistics` is a full-table scan, unauthenticated, uncached
- **Where:** `src/core/database.js:128-141` (`COUNT(*)`, `AVG`, `MAX`, `MIN`, `COUNT(DISTINCT gpu)`, `COUNT(DISTINCT os)` — no `WHERE`), exposed at `server.js:106-114` (`GET /leaderboard/stats`).
- **What:** Every call scans the whole table and computes 6 aggregates including two `COUNT(DISTINCT …)` (which defeat index-only scans). Unauthenticated and uncached → an easy hammer target (compounds security S-H1/S-C2).
- **Fix:** cache stats (invalidate on insert), or compute incrementally; at minimum rate-limit the endpoint.

### P-M12. Duplicate route + duplicated/inlined SQL (maintainability → perf drift risk)
- **Where:** `server.js:28-42` and `:88-103` (byte-identical `GET /leaderboard`; second is dead — Express binds the first); `server.js:70-75, 121-128, 142-149, 162-167` inline SQL that duplicates `database.js:88-125` helpers (which are exported but never imported — prior M2/A20).
- **What:** Two sources of truth per query. Not a direct perf cost today, but it means a future index/query optimization applied to one copy silently misses the other — perf regressions hide in the dead copy.
- **Fix:** delete the duplicate route; routes should call the `database.js` helpers; optimize in one place.

### P-I4. Database strengths to preserve
- Parameterized queries everywhere (security-positive, also plan-cache friendly).
- Indexes on `score DESC`, `date DESC`, `gpu`, `cpuCores` (`database.js:38-43`) — the right columns for the query patterns.
- `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` — idempotent init.

---

## 5. Vite build configuration / bundle optimization

### P-H8. Main bundle 576 KB raw / ~149 KB gzip — Three.js inlined, no vendor splitting
- **Where:** `dist/assets/main--rfuPUQa.js` = 576 KB raw, **149 KB gzip** (measured). `vite.config.js:6-13` (two HTML inputs, no `manualChunks`, no `build.target`).
- **What:** The main chunk inlines Three.js (~600 KB unminified core) + lil-gui + app code. No `manualChunks` means Three.js is not split into a stable vendor chunk, so **any app change invalidates the whole 149 KB gzip chunk** in users' caches (poor long-term caching). The worker (`physics.worker-*.js`, 5 KB) and leaderboard (`leaderboard-*.js`, ~1 KB) are correctly separate small chunks.
- **Quantification:** 149 KB gzip is acceptable for a 3D app but not great; the caching churn is the bigger issue than the absolute size.
- **Fix:** add `build.rollupOptions.output.manualChunks` to split `three` (and `lil-gui`) into vendor chunks → app changes no longer bust the vendor cache; set an explicit `build.target` (e.g. `['es2020','chrome90','safari14']`) to avoid over-transpilation bloat.

### P-M13. ~2.2 MB of unused images copied into every deploy
- **Where:** `public/NebulaLogo.png` (1.18 MB), `public/screenshot.png` (1 MB), `public/leaderboard-data.json` (1.4 KB) — all copied verbatim into `dist/` by Vite's public-dir handling; `dist/` listing confirms all three ship.
- **What:** `NebulaLogo.png` and `screenshot.png` are referenced only by README/docs, **not by the app** (prior M15), yet they are deployed to the public site, wasting ~2.2 MB of bandwidth per deploy and inflating Pages storage. `leaderboard-data.json` is dead in the root app (only the `nebula-ausp-fresh` snapshot uses it) yet ships (also security S-M8).
- **Fix:** move doc-only images out of `public/` (e.g. `docs/` or a CDN), or delete; `git rm --cached` the tracked ones; remove `leaderboard-data.json` from the root `public/`.

### P-M14. `package.json` bundled into the client (size + info leak)
- **Where:** `src/main.js:9` (`import packageJson from '../package.json'`), used only for `.version` (`:401, 403`).
- **What:** Bundles the full manifest (dependency list, scripts) into the client JS — minor size cost and a dependency-inventory leak (security S-L2). Vite inlines the whole JSON module.
- **Fix:** inject only `version` via `define` at build time, or generate a `version.js`; avoids bundling the manifest.

### P-L3. `base: '/nebula-ausp/'` hardcoded; COOP/COEP dev-only
- **Where:** `vite.config.js:5` (`base`), `:14-19` (COOP/COEP under `server` only).
- **What:** Hardcoded `base` breaks silently on repo rename. COOP/COEP (needed for any future SharedArrayBuffer/WASM-threads work, §P-C1) is set **only in dev**; `preview` and the production Pages build have no headers (and Pages can't set them). Under dev COEP, the cross-origin Google Fonts link is blocked → fonts silently fail in development (prior M32). Not a direct perf cost, but it constrains the production optimization path (SAB overlap) and breaks dev fonts.
- **Fix:** derive `base` from the repo name or env; self-host fonts (also security S-L3); document that SAB-based overlap requires a hosted origin with headers.

### P-I5. Build strengths to preserve
- Two-entry multi-page build (`index.html`, `leaderboard.html`) correctly splits per-page chunks.
- Worker is a separate small chunk (5 KB) — good code splitting.
- Orphan shaders (`GodRaysShader.js`, `ConvolutionShader.js`) are **not imported**, so tree-shaking excludes them from the bundle (they only clutter the source tree, prior M16/A2 — no bundle cost).
- Default esbuild minification + no production sourcemaps (no `.map` files in `dist/assets/`) — appropriate.
- CSS is a single small chunk (7.8 KB).

---

## 6. UI re-renders / DOM thrashing

### P-H9. `benchmarkStatusEl.innerHTML` rewritten every frame
- **Where:** `src/main.js:1043-1045` (`ui.benchmarkStatusEl.innerHTML = benchmarkController.getStatus()`), `src/core/benchmark.js:496-510` (`getStatus()` returns an HTML string with a **live timer** recomputed each call).
- **What:** During a benchmark, the status element's `innerHTML` is reassigned **60×/s**. Each assignment triggers a full HTML parse + DOM subtree rebuild + layout. The timer text changes every frame, so the whole block (bold stage label, particle count, "Time left: Xs") is reparsed even though only the number changes. This is avoidable GC churn + layout work in the hottest loop, competing with render for main-thread time.
- **Fix:** split the static parts (set once on state change) from the live timer (update a single `textContent` node each frame). Never rebuild the whole `innerHTML` per frame.

### P-H10. 6+ metric `textContent` writes + memory read every frame
- **Where:** `src/main.js:990-1008` — `fps`, `particles`, `consumed`, `physicsCpu`, `renderTime`, `memory` each get a `textContent` write every frame; `memory` also reads `performance.memory.usedJSHeapSize` every frame (`:1002-1009`).
- **What:** Each `textContent` write invalidates layout for that node; 6+ writes/frame plus a `performance.memory` read (which can itself be costly and is Chrome-only) every frame. `performance.memory` is gated behind `if (performance.memory)` but still polled 60×/s where available.
- **Fix:** throttle metric DOM updates to ~4–10 Hz (the perf graphs already smooth at a lower visual rate); update `memory` at most once per second. Use `requestAnimationFrame`-batched writes or only write when the displayed (rounded) value changes.

### P-M15. Two perf-graph canvases fully redrawn every frame
- **Where:** `src/main.js:1014-1040` → `updatePerfGraph` (`:1102-1289`), called for `cpuGraph` and `gpuGraph` every frame.
- **What:** Each graph redraw does: `clearRect`, 5 grid lines, a 240-point polyline (`stroke`), a 240-point filled gradient area (`fill`), a marker arc, legend text (`measureText` + `fillText`), and min/max annotations — **twice per frame** (two canvases). That's ~1 000 canvas ops + 2 gradient allocations + 2 `measureText` calls per frame. Canvas 2D at this rate is non-trivial main-thread cost.
- **What helps:** ring buffer (no realloc), EMA smoothing, `WeakMap` per-canvas state (no leak), defensive guards. The redraw is just too frequent.
- **Fix:** throttle graph redraws to ~10–15 Hz (the data is already smoothed; 60 Hz redraw is visually indistinguishable); cache the gradient (it only depends on canvas height); cache `measureText` width per label.

### P-M16. Jet update writes geometry + constant `setDrawRange` every frame
- **Where:** `src/main.js:1510-1553` (`updateJets`), called every frame from `animate()` (`:1065`).
- **What:** 1 500 jet particles are integrated每 frame and `jets.geometry.attributes.position.needsUpdate = true` + `setDrawRange(0, visibleJetParticles)` (`:1551-1552`) are set every frame — but `visibleJetParticles` always equals `MAX_JET_PARTICLES` (1 500), so `setDrawRange` is constant (pointless call). The per-particle integration (lifetime, velocity, position) is legitimate work, but the 8 000-object allocation (§P-M8) means the loop bound is inflated.
- **Fix:** remove the constant `setDrawRange`; allocate only the used particles; consider throttling jet updates if visually acceptable.

### P-I6. UI strengths to preserve
- Particle slider is **debounced** (100 ms, `src/main.js:104-105, 804-808`) — avoids reset storms.
- Label updates on `input` for responsiveness while the heavy reset is debounced (`:793-796`).
- Perf-graph ring buffers + EMA smoothing + `WeakMap` state (no leaks, no realloc).
- Metrics/controls are cached DOM refs from `createUI()` (`ui.js:111-153`) — no repeated `getElementById` in the loop.
- `renderSystemInfo` rebuilds the structured panel once (not per frame).

---

## 7. API response times & caching strategy

### P-M17. No caching, no ETag, no compression on any endpoint
- **Where:** `server.js` throughout (no `Cache-Control`, no `ETag`, no `compression` middleware, no conditional-request handling).
- **What:** Every `GET /leaderboard`, `/stats`, `/gpu/:gpu`, `/cpu/:cores`, `/score/:id` hits SQLite and returns a fresh JSON body. The leaderboard top-N changes only on insert, so it is highly cacheable, yet each page load re-queries and re-transfers. No gzip/brotli compression on JSON responses (which are very compressible). No `ETag`/`Last-Modified` for conditional requests.
- **Fix:** add `Cache-Control: public, max-age=30` (or `s-maxage` for a CDN) on `GET /leaderboard` and invalidate on insert; add `ETag` + honor `If-None-Match` (304s); add `compression()` middleware; consider `stale-while-revalidate`.

### P-M18. Hardcoded `localhost:3000` makes production API latency moot (feature dead)
- **Where:** `src/main.js:671`, `src/leaderboard.js:5`.
- **What:** In production the client calls the **visitor's own** port 3000, so there is no real API to measure — the leaderboard fails instantly (connection refused) or hits an arbitrary local service. This is primarily a correctness/security bug (security S-H2), but from a perf-audit standpoint it means **production API response times are undefined/nonexistent** and all caching strategy below is moot until the base URL is fixed.
- **Fix:** configurable API base (security S-H2) before any caching work matters in production.

### P-L4. Per-insert rank query adds write latency
- **Where:** `server.js:70-75` (overlaps §P-H7).
- **What:** Each POST does an insert **plus** a second `ROW_NUMBER` query to compute the rank, doubling the write-path DB round-trips. At scale this adds latency to every submission.
- **Fix:** derive rank from `COUNT(*) WHERE score > new_score` (O(log n)) or compute asynchronously; overlaps the §P-H7 fix.

### P-I7. API strengths to preserve
- Parameterized queries (plan-cache friendly, security-positive).
- Indexes on the queried columns (§P-I4).
- `express.json()` parses once; routes are thin.
- Cap at 100 rows on reads (once the lower-clamp bug, security S-C2, is fixed).

---

## 8. Performance risk matrix

| ID | Severity | Area | One-line | Quantified impact |
|----|----------|------|----------|-------------------|
| P-C1 | CRITICAL | Architecture | Physics/render serialized, no overlap | Frame ≈ T_phys + T_render (~2× budget waste) |
| P-C2 | CRITICAL | Memory | 500k particle ceiling over-allocated | ~20 MB worker (8 MB dead) + 44 MB GPU for unreachable counts |
| P-H1 | HIGH | Render | `antialias` wasted under EffectComposer | Unused MSAA framebuffer |
| P-H2 | HIGH | Render | Unclamped devicePixelRatio | 4–16× fill-rate on hi-dpi |
| P-H3 | HIGH | Render | ~13 full-screen post passes, never isolated | Dominant GPU cost, esp. hi-dpi |
| P-H4 | HIGH | Render | 3 nebula spheres, per-pixel 3D simplex | Heavy fragment cost every frame |
| P-H5 | HIGH | Physics | O(n×72) neighbor field | ~8.6M checks/step at 120k |
| P-H6 | HIGH | Memory | 44 MB GPU instanced buffers at 500k | −31 MB achievable at 150k |
| P-H7 | HIGH | DB | ROW_NUMBER over full table per query/insert | O(n log n)/submission |
| P-H8 | HIGH | Bundle | 576 KB / 149 KB gzip, no vendor split | Cache-bust on every app change |
| P-H9 | HIGH | DOM | Status innerHTML rewritten 60×/s | Parse+layout in hot loop |
| P-H10 | HIGH | DOM | 6+ metric writes + memory read/frame | Layout invalidation 60×/s |
| P-M1 | MEDIUM | Render | 20-tri icosahedron particles | 1.6M tris/frame at 80k |
| P-M2 | MEDIUM | Render | Dead starRenderer WebGL context | Wasted context + framebuffers |
| P-M3 | MEDIUM | Render | Ghost particles, count never shrinks | Stale instances keep drawing |
| P-M4 | MEDIUM | Physics | cbrt per particle in neighbor field | Loop-invariant work O(n) |
| P-M5 | MEDIUM | Physics | noise closure per particle/step | 3.6M allocs/s in extreme |
| P-M6 | MEDIUM | Physics | No worker error/liveness reporting | Silent freeze on crash |
| P-M7 | MEDIUM | Memory | Dead worker allocations | ~8 MB waste |
| P-M8 | MEDIUM | Memory | 8000 jet objects, 1500 used | 6500 dead objects |
| P-M9 | MEDIUM | Memory | No teardown/disposal | Context/buffer leak risk |
| P-M10 | MEDIUM | DB | No WAL mode | Reader/writer contention |
| P-M11 | MEDIUM | DB | Stats full-scan, uncached, unauth | DoS surface |
| P-M12 | MEDIUM | DB | Duplicate route + inlined SQL | Perf drift risk |
| P-M13 | MEDIUM | Bundle | 2.2 MB unused images deployed | Bandwidth/storage waste |
| P-M14 | MEDIUM | Bundle | package.json in client | Size + dep leak |
| P-M15 | MEDIUM | DOM | 2 graphs fully redrawn/frame | ~1000 canvas ops/frame |
| P-M16 | MEDIUM | DOM | Jet setDrawRange constant + 8k loop | Inflated per-frame work |
| P-M17 | MEDIUM | API | No cache/ETag/compression | Re-query + re-transfer always |
| P-M18 | MEDIUM | API | Hardcoded localhost → prod API dead | Production latency undefined |
| P-L1 | LOW | Render | Per-frame Frustum/Matrix4 allocs | GC churn |
| P-L2 | LOW | Render | Dead star twinkle timer | Wasted 100ms call |
| P-L3 | LOW | Build | Hardcoded base; COOP/COEP dev-only | Rename break; SAB blocked |
| P-L4 | LOW | API | Per-insert rank query | Write-path latency |

---

## 9. Recommended optimization roadmap (prioritized)

**Tier 1 — highest impact, deployment-safe, low risk:**
1. **P-H2** clamp `devicePixelRatio` to ≤ 2 (one line; big hi-dpi win).
2. **P-C2 + P-H6 + P-M7** drop `MAX_PARTICLES` to the real ceiling (120k–150k), delete dead `accelerations`/`masses`, resize GPU instanced buffers (−12 MB worker, −31 MB GPU, smaller transfer buffer).
3. **P-H9 + P-H10 + P-M15** stop per-frame `innerHTML`/metric/graph rebuilds — update text nodes and throttle graphs/memory to 4–10 Hz.
4. **P-M2 + P-L2** delete the dead `starRenderer` and dead star-twinkle timer.

**Tier 2 — meaningful, moderate effort:**
5. **P-H1** remove `antialias` (or add MSAA to the composer RT).
6. **P-M1** switch particle geometry to billboard/points (~10× triangle reduction).
7. **P-H3 + P-H4** make benchmark post-processing isolation real; reduce nebula layers/resolution.
8. **P-M4 + P-M5** hoist `getEventHorizonRadius` and the `noise` closure out of the particle loop.
9. **P-H7 + P-M10 + P-M11 + P-L4** replace `ROW_NUMBER` rank with `COUNT(*)`, enable WAL, cache/rate-limit stats, dedupe routes/SQL.
10. **P-H8 + P-M13 + P-M14** add `manualChunks` vendor splitting, set `build.target`, remove unused images + `package.json` bundling.

**Tier 3 — architectural / larger:**
11. **P-C1** double-buffer (two ArrayBuffer pairs) for partial physics/render overlap, or SAB on a hosted origin with COOP/COEP.
12. **P-H5** spatial hashing or lower neighbor sampling for `complex`/`extreme` at high counts (or WASM if ever built).
13. **P-M6 + P-M9** worker error reporting + full teardown/disposal lifecycle.
14. **P-M17 + P-M18** fix the API base, then add caching/ETag/compression.
15. **P-M3** fix ghost-particle count shrink (correctness + perf).

> **Note:** Tier 1 items 1–4 are each small, isolated changes with large payoff and no architectural risk — they should precede any larger refactor. The serialized physics/render model (P-C1) is the deepest ceiling but is partly forced by GitHub Pages' inability to set COOP/COEP headers; the double-buffer option is the deployment-safe path to partial overlap.

---

*End of performance audit. Security companion: `work/audit/security_audit.md`. Prior reports: `work/audit/code_quality_report.md`, `work/audit/github_health_report.md`, `work/audit/anomalies.md`.*
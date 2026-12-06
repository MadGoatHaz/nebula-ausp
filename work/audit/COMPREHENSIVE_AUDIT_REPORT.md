# NEBULA AUSP COMPREHENSIVE AUDIT REPORT
**Date:** 2026-12-06
**Project Version:** 0.9.21

**Compiled from:**
| Source report | File | Focus |
|---|---|---|
| Code Quality Audit | `work/audit/code_quality_report.md` | Full-source defect audit (C/H/M/L findings) |
| Anomalies Register | `work/audit/anomalies.md` | 36 discrete verifiable anomalies (A1–A36) |
| Security Audit | `work/audit/security_audit.md` | Vulnerabilities, deps, CI supply chain (S-* findings) |
| Performance Audit | `work/audit/performance_audit.md` | Render/physics/memory/DB/bundle/DOM/API (P-* findings) |
| Feature Expansion Plan | `work/audit/feature_expansion_plan.md` | Gap analysis, competitive landscape, P0–P3 roadmap |
| Testing & Infrastructure | `work/audit/testing_infrastructure_report.md` | Zero-test verdict, T0–T6 / I0–I4 plans |
| GitHub Repository Health | `work/audit/github_health_report.md` | Repo metadata, CI state, dormancy, security alerts |

> Note: `work/audit/codebase_structure.md` was not produced as a standalone file; the codebase structure map is consolidated from `feature_expansion_plan.md` §2 (Current State Map) and `code_quality_report.md` scope/method sections, and is reproduced in §6.0 below.

---

## EXECUTIVE SUMMARY

### Project overview and current state

Nebula AUSP is a **zero-install, browser-based hardware benchmark** with a visually spectacular Three.js black-hole/nebula particle simulation. It scores CPU, GPU, and combined system performance via an adaptive N-body physics workload (Max-Q particle-count search → GPU/CPU/Combined gauntlet stages), backed by an Express + SQLite leaderboard API. The rendering and worker code shows genuine performance engineering (transferable-buffer ping-pong, instancing, LOD culling, ring-buffer perf graphs, debounced sliders, statistical validity gates).

**Current state is paradoxical:** strong Phase-1 engineering ambition, undermined by correctness, security, and verification defects in the two headline features:

1. **The benchmark does not reliably measure what it claims.** Stage isolation is a no-op (`composer.enabled` and material `.visible` are not real Three.js properties; A7/A8/C2), the particle search can terminate at 0 particles (H3/A12), and "physics CPU ms" actually measures worker round-trip including main-thread render time (M6/A24). Scores are not comparable across systems the way the UI implies.
2. **The leaderboard is a live stored-XSS vector and is broken in production.** User-supplied names render via `innerHTML` (C1/S-C1/A6) on the *live* GitHub Pages site; the client hardcodes `http://localhost:3000` (C3/S-H2/A9), so production submissions POST the user's system fingerprint to the visitor's own machine; the API itself has no hosting target at all (H10/S-H6).
3. **There is zero automated verification.** No tests, no lint, no type checking, no CI gate — for a project whose headline feature is *measurement*, this is itself a critical quality risk (testing report §1.1).
4. **Large dead-code and repo-hygiene surface:** a divergent full project snapshot (`nebula-ausp-fresh/`, H9/A5), a dead second WebGL context (H6/A14/P-M2), ~8 MB of dead worker allocations (M4/A18/P-M7), orphaned shaders (M16/A2), phantom Rust "Phase 3" documentation (M34/A26), and the repo itself is named `nebula-ausp-fresh` in `package.json`.
5. **The repository is dormant** (~13 months without commits, last push 2025-11-09), with Dependabot alerts disabled, 27 open dependency vulnerabilities (4 critical), and one real CI bug (retry loop masks total install failure).

### Critical issues requiring immediate attention

| # | Issue | Source IDs | Live exposure? |
|---|---|---|---|
| 1 | **Stored XSS** via leaderboard `name` → `innerHTML`, unvalidated server input, wildcard CORS, no CSP | C1 / S-C1 / A6 + S-H1 / S-H4 | **Yes — live Pages site** |
| 2 | **Hardcoded `http://localhost:3000`** API base → production leaderboard dead + fingerprint exfiltration to arbitrary local service | C3 / S-H2 / A9 | **Yes — live Pages site** |
| 3 | **No CSP / security headers** anywhere (static build has no meta CSP; server has no helmet) | S-H4 | **Yes** |
| 4 | **Negative `limit` → full-table dump** (unauthenticated DoS amplification + fingerprint leak) | S-C2 / H2 / A21 | Latent (API not hosted) |
| 5 | **Benchmark stage isolation is fictional** — post-processing and nebula toggles are no-ops | C2 / A7 / A8 | Yes (measurement integrity) |
| 6 | **Worker crash = silent permanent freeze** — no error channel, unreachable error handler | C4 / A10 / P-M6 | Yes (stability) |
| 7 | **`resetParticlesSafely` deadlock + cross-caller resolver race** — untimed promise, shared resolver slot | C5 / A11 | Yes (stability) |
| 8 | **27 dependency vulnerabilities (4 critical)** incl. `proxy-addr` IP-spoofing in the Express path and `tar` arbitrary-file-write in the `sqlite3` build chain; CI runs `npm install` (not `ci`) | S-H5 / S-M2 | Build-time: yes (every CI run) |
| 9 | **Physics/render serialization + 500k over-allocation** — ~2× frame-budget waste, ~64 MB allocated for unreachable counts | P-C1 / P-C2 | Performance ceiling |

### Strategic opportunities

1. **Own the "one link, one score, one picture" category.** No fetched-verified competitor (BrowserBench.org, 3DMark, WebXPRT) combines machine-level hardware profiling, zero install, adaptive fairness, and a visual workload. The strategy is not to out-score 3DMark — it is to clone its comparison/Hall-of-Fame mechanics on top of Max-Q's fairness story.
2. **WebGPU GPGPU compute stage** (~88% global availability, verified) is the technical flagship; `timestamp-query` would also fix the current main-thread-approximated GPU timing.
3. **Bottleneck-intersection visualization** — the project's best idea (CPU-ms vs GPU-ms crossing point) made visible; highest value-per-effort visualization.
4. **Deployed backend** is the single biggest unlock: it makes sharing/percentiles/attestation/embedding possible and is the path to eventually unlocking SharedArrayBuffer-based physics/render overlap.
5. **Credibility surface** — publishing methodology, per-run validity/σ, deterministic-seed runs. No browser benchmark currently markets rigor; the machinery already exists in code, it is just invisible to users.

### Risk assessment

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| XSS payload planted on live leaderboard (any origin can POST; wildcard CORS) | High (trivially exploitable) | High (session theft, defacement, drive-by malware) | Phase 1: escape + validate + CSP + CORS allow-list |
| User fingerprint POSTed to unknown local service on port 3000 | Certain (happens on every production submit) | Medium | Phase 1: configurable API base + gate UI when unreachable |
| Benchmark scores discredited (isolation no-ops, 0-particle runs, mislabeled metrics) | High (affects every run) | High (product credibility) | Phase 3 (fixes) gated by Phase 2 (tests) |
| Silent app freeze on worker crash | Medium | Medium (UX, invisible regressions) | Phase 1: worker error channel |
| Supply-chain compromise via unpinned CI installs / unpatched deps | Low–Medium | High | Phase 1: `npm audit fix`, `npm ci`, Dependabot |
| Schema drift when C1/H5 fixes land (no migrations exist) | High (guaranteed on first schema change) | Medium | Phase 2: migrations + `db:migrate` |
| Solo-maintainer burnout / scope creep | Medium | Medium | Phase gating; reject accounts/AI-stage now; stage registry keeps work additive |
| Repo dormancy signals abandonment to contributors/users | Certain (13 months) | Low–Medium | Phase 2: coherent release path, metadata fixes |

---

## FINDINGS SUMMARY

Findings are deduplicated across the seven source reports. Cross-report aliases are shown (e.g. "C1/S-C1/A6" = same defect found independently by the code-quality, security, and anomalies audits).

### Critical Issues (Must Fix)

| ID | Severity | Area | Finding | Impact | Remediation approach |
|----|----------|------|---------|--------|---------------------|
| C1 / S-C1 / A6 | CRITICAL | Security (client) | **Stored XSS via leaderboard `name`**: `src/leaderboard.js:26-32` interpolates raw `entry.name` (and `gpu`, `date`) into `innerHTML`; `server.js:45-86` accepts any string; `database.js:49-72` stores verbatim. Client `maxlength` is bypassable via direct POST. Payload persists and re-executes on every leaderboard view. | Session/cookie theft, defacement, drive-by malware on the public site. **Exploitable today on live Pages.** | Render via `textContent`/`createElement`; server-side name validation (length ≤ 50, printable charset, reject/strip `<>`&`&`); strict CSP (`default-src 'self'`); escape the same sink class in `renderSystemInfo` (`main.js:330-336`, `610-622`). |
| C2 / A7 / A8 | CRITICAL | Benchmark integrity | **Stage isolation is fictional**: `benchmark.js:197-199,222-224,247-249` sets `composer.enabled` (not a real `EffectComposer` property) and `nebulaMaterials.forEach(m => m.visible=…)` (visibility lives on meshes, not materials; nebula meshes are never returned from `createScene`, `scene.js:320`). | The three gauntlet stages differ only in particle quality/mass; "GPU time" includes full post-processing; "physics CPU" includes render time. **Scores are scientifically meaningless and not cross-comparable.** | Toggle individual passes (`bloomPass.enabled` etc.); return nebula meshes/group from `createScene` and toggle `.visible` on objects; add property-injection tests after the fix. |
| C3 / S-H2 / A9 | CRITICAL→HIGH* | Security + correctness | **Hardcoded `http://localhost:3000`** (`main.js:671`, `leaderboard.js:5`). Production is static GitHub Pages, so every submit/load hits the visitor's own port 3000: feature dead, or system fingerprint (GPU/CPU/OS/browser/resolution) POSTed to an arbitrary local service. | Production leaderboard non-functional; data-exfiltration-to-untrusted-local-endpoint risk. **Live today.** | Single configurable API base (`import.meta.env.VITE_API_URL` + sane dev default) shared by both client files; gate leaderboard UI client-side when unreachable; host the API and point at it. |
| C4 / A10 / P-M6 | CRITICAL | Stability | **Worker crash = silent permanent freeze**: `physics.worker.js:518-615` has no try/catch and never posts errors; `main.js:506-575` handles a `'worker_error'` type the worker never sends; no `physicsWorker.onerror`. The buffer ping-pong is the only liveness channel — any uncaught exception detaches the loop forever (`animate()` early-returns, `main.js:971-973`). The `alert()` at `main.js:523` is dead code. | App appears to hang with zero diagnostics; only recovery is page reload; perf regressions from worker crashes are invisible. | Wrap worker `onmessage` in try/catch → post `{type:'worker_error'}`; set `physicsWorker.onerror` in main; surface in-page error; stop/restart loop deliberately. |
| C5 / A11 | CRITICAL | Stability | **`resetParticlesSafely` deadlock + resolver race**: untimed promise on a single shared `resolveStateUpdate` slot (`main.js:108-165`, `762-767`). If the worker never confirms (crash per C4, or hidden-tab rAF throttling), `particleResetInProgress` stays true and **all subsequent resets queue forever**; concurrent callers (sandbox reset vs benchmark state change) cross-resolve each other's promises. | Permanent reset lockout; false confirmations (reset proceeds believing the worker confirmed something it never saw). | Per-request resolver map with correlation ids (or a proper request/response protocol); timeout that rejects and clears `particleResetInProgress`; mutual exclusion between sandbox resets and benchmark-driven changes. |
| S-C2 / H2 / A21 | CRITICAL (security re-grade) | API / DoS | **Negative `limit` bypasses the cap → full-table dump**: `Math.min(limit, 100)` has no lower clamp (`server.js:30-31,91-92,120,128,141,149`); SQLite treats negative LIMIT as unlimited. `?limit=-1` returns every row including system fingerprints. | Unauthenticated, unthrottled amplification/DoS + privacy leak once the table grows. (Latent while API is unhosted; becomes live the moment it is.) | `const lim = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 10, 100));` + regression test. |
| P-C1 | CRITICAL (architectural) | Performance | **Physics/render strictly serialized**: worker owns buffer only while computing; main thread only while rendering; they never overlap. Frame time ≈ T_physics + T_render, roughly halving usable budget vs an overlap design. | Dropped frames well before either subsystem saturates; deepest throughput ceiling. Constrained: true overlap needs SharedArrayBuffer, impossible on GitHub Pages (no custom headers). | Deployment-safe path: double-buffer (two ArrayBuffer pairs) so worker can step frame N+1 while main renders frame N; shrink T_physics (see P-H5/P-M4/P-M5); SAB only if a header-capable host is adopted. |
| P-C2 / P-H6 / M4 / M20 / A18 / P-M7 | CRITICAL (perf re-grade) | Memory | **`MAX_PARTICLES = 500000` massively over-allocated**: ~20 MB worker buffers (12 MB positions + 6 MB dead `accelerations` + 2 MB dead-in-forces `masses`) + ~44 MB GPU instanced attributes — for counts the UI (150k max) and benchmark (120k hard cap) can never reach. ~8 MB is pure waste. | ~64 MB allocated for unreachable counts; inflated per-frame transfer buffer; misleading physics code. | Set `MAX_PARTICLES` to the real ceiling (120k–150k); delete dead `accelerations`/`masses`/`markConsumed`; size GPU buffers to the render cap (−12 MB worker, −31 MB GPU). |

\* C3 is graded HIGH in the security report and CRITICAL in the code-quality report; consolidated here as must-fix Phase 1 because it is both a production-correctness bug and a live exfiltration path.

### High Priority Issues (Should Fix)

#### Security
| ID | Finding | Remediation |
|----|---------|-------------|
| S-H1 / H1 | **Wildcard CORS + no rate limiting + no auth** on leaderboard API (`server.js:13`, `45-86`). Any origin can read all scores and POST unlimited rows — this is what makes C1 remotely plantable by *any* website; scores are trivially fabricated (`score: 999999` → rank #1). | Restrict CORS to deployed origin(s); `express-rate-limit` (per-IP, tighter on POST); validation schema; consider nonce/HMAC submission attestation before public launch. |
| S-H3 / M33 | **Input-validation gaps on every endpoint**: `name` unvalidated (enables C1); `score` only finite & >0 (fractional scores land in INTEGER column; no upper bound); `system.*` fields not type-validated (object → driver → 500, or junk re-rendered via innerHTML); `parseInt` NaN → 500 instead of 400. | Shared JSON-schema/zod used by client and server; `express.json({limit:'10kb'})`; 400 on NaN params; integer score + plausible bounds; type-check every `system.*`. |
| S-H4 | **No CSP, no security headers, no helmet** (server or static meta). Absence of CSP is what allows C1's inline `onerror` to execute. Google Fonts loaded cross-origin without SRI/preconnect discipline. | `helmet()` server-side + CSP meta tag for the Pages build; `X-Content-Type-Options`, `Referrer-Policy`, frame guards; self-host fonts. |
| S-H5 | **27 dependency vulnerabilities (4 critical, 15 high, 6 moderate, 2 low)** per `npm audit`: runtime — `proxy-addr` (critical, IP spoofing in Express path), `body-parser` (3 high), `path-to-regexp` (2 high), `qs` (5 moderate); build/CI — `tar` (~20 advisories via `sqlite3`→node-gyp, fix is breaking `sqlite3@6`), `shell-quote` (critical), `vite` (11 high), plus rollup/postcss/minimatch-family/source-map-js/ip-address/nanoid/glob/cacache/rimraf. | `npm audit fix` (non-breaking, clears runtime + most build toolchain); schedule tested `sqlite3` v6 upgrade; CI `npm ci` + Dependabot (S-M2/S-M3). |
| S-H6 / H10 | **No hosting story for the API + duplicate deploy paths**: `server.js`/`database.js`/`leaderboard.db` have no deployment target; `package.json` `deploy` script is internally inconsistent (bumps version without committing/tagging, then pushes no tags; CI never runs it). Ambiguous deploy provenance is a security control gap, not just hygiene. | Decide architecture (hosted API vs static-only); remove the duplicate deploy path; single reviewed CI-only deploy; coherent version bump→commit→tag. |

#### Performance
| ID | Finding | Quantified impact | Remediation |
|----|---------|-------------------|-------------|
| P-H1 | `antialias: true` wasted under EffectComposer (MSAA applies to default framebuffer, never used) | Unused multisampled framebuffer | Drop `antialias` or enable MSAA on the composer render target |
| P-H2 / L6 | Unclamped `devicePixelRatio` (`scene.js:22,44`), never re-read on monitor change, no adaptive downgrade | 4–16× fill-rate on hi-dpi | Clamp to `min(dpr, 2)`; optional dynamic downgrade under load — **cheapest highest-impact win** |
| P-H3 | Post-processing ≈ 13 full-screen passes/frame (UnrealBloom 5-level mip chain + film + vignette + RenderPass), never isolated | Dominant GPU cost, esp. hi-dpi | Real per-pass benchmark toggling (with C2 fix); lower bloom resolution on weak GPUs; user enable/disable controls |
| P-H4 | 3 nebula spheres run per-pixel 3D simplex noise, full-screen, animated every frame, additive overdraw | Heavy fragment cost every frame | Reduce to 1–2 layers; render to low-res texture and upscale; skip when off-screen / during CPU stage |
| P-H5 | `integrateNeighborField` is O(n × 72) — ~8.6M neighbor checks/step at the 120k benchmark cap | Hard ceiling on complex/extreme quality at high counts | Reduce target samples (72→32–48); spatial hashing; cap complex/extreme counts; WASM later |
| P-H7 / P-L4 | `ROW_NUMBER()` window function over the full table per query **and per insert** (rank lookup) | O(n log n) per submission; doubles write-path round-trips | `SELECT COUNT(*)+1 WHERE score > ?` (O(log n) with index); cache ranked top-N; drop ROW_NUMBER from read paths |
| P-H8 | Main bundle 576 KB raw / ~149 KB gzip; Three.js inlined, no `manualChunks`, no `build.target` | Every app change busts the whole vendor chunk in user caches | `manualChunks` vendor splitting (three, lil-gui); explicit `build.target` |
| P-H9 / M8 / A30 | `benchmarkStatusEl.innerHTML` rewritten 60×/s during benchmarks (full HTML parse + DOM rebuild + layout in the hottest loop) | GC churn + layout competing with render | Split static parts (state-change only) from live timer (single `textContent` node) |
| P-H10 | 6+ metric `textContent` writes + `performance.memory` read every frame | Layout invalidation 60×/s | Throttle metrics to 4–10 Hz; memory ≤ 1 Hz; write only on rounded-value change |

#### Code quality / correctness
| ID | Finding | Remediation |
|----|---------|-------------|
| H3 / A12 | **Max-Q search can terminate at `maxQValue = 0`**: search starts at 0 (always passes); failure path re-tests the same known-passed count (wasting 4.5 s/stage); all-fail ⇒ gauntlets run with zero particles | Nonzero baseline; never re-test known-passed counts; refuse gauntlets at `maxQValue === 0` (mark invalid) |
| H4 / A13 | `Log.complete()` invoked twice on invalid runs; bogus ignored second argument ⇒ corrupted downloaded logs (duplicate FINAL SCORE sections + events) | Single terminal call path; extend `Log.complete(score, meta)` if metadata wanted |
| H5 / A27 | Invalid runs enable "Submit Score" but server rejects `score <= 0` ⇒ permanent "Server error: 400" dead end for sub-6-FPS machines | Keep Submit disabled for invalid runs with explanation, or surface server message |
| H6 / A14 / P-M2 | Dead second WebGL context (`starRenderer`, `scene.js:37-50`) — created, styled, never rendered/appended/returned/disposed | Delete it (or implement deliberately with disposal) |
| H7 / A16 / L14 | Scenario presets corrupt the BH-mass slider: raw mass (e.g. 400000) written into a slider remapped to 1–10 with exponential mapping; DOM clamps while `simState` diverges; label stale; next input jumps mass discontinuously; HTML attributes (50000–1000000) disagree with JS | One mapping module; presets write slider *position* (inverse map) + refresh label; align HTML attributes |
| H8 / A17 / P-M3 | **Ghost particles**: `particleInstances.count` never shrinks (`max(count, visible)`) + 50k-per-frame update cap ⇒ stale instances keep rendering at old positions; instances 50k–80k drawn with transforms from up to N frames ago | Track last rendered count and shrink deliberately (or fade); align update cap with render cap |
| H9 / A5 | **`nebula-ausp-fresh/` divergent stale snapshot committed in-repo**: version 0.0.0 vs 0.9.21, different three/vite/lil-gui versions, `PARTICLE_STRIDE` 8 vs 6, different UI API, no server, static-JSON leaderboard; root `package.json` name is literally `nebula-ausp-fresh` | Remove from repo (or archive branch); reconcile `package.json` name |
| M1 / A1 | Duplicate byte-identical `GET /leaderboard` route (second is dead); comment/route drift (`/leaderboard/:id` vs `/leaderboard/score/:id`) | Delete duplicate; fix comments |
| M2 / A20 | Dead database helpers (`getScoreById`, `getScoresByGpu`, `getScoresByCpuCores` exported, never imported) + SQL inlined in routes — two sources of truth per query | Routes call helpers; delete inlined SQL (or delete helpers if not refactoring) |
| M12 / A23 | `Log.generateSessionId()` called twice ⇒ header ID ≠ `benchmark_start` event ID (correlation breaks); deprecated `substr` | Single session ID; `substr`→`slice` |
| M13 | `MIN_SAMPLES_PER_STAGE = 60` invalidates every run below ~6 FPS — benchmark penalizes exactly the low-end systems it claims to measure | Adaptive sample thresholds or time-based validity; explained outcome instead of dead-end 400 |
| M10 / A22 | WebGPU detection misuses API (`adapter.info` instead of `requestAdapterInfo()`) ⇒ throws into catch ⇒ WebGPU GPU detection **silently never works**; speculative ray-tracing feature names | Use `requestAdapterInfo()`; gate probes on defined names; spec-compliant mock as living test |
| M24 | Benchmark async chain is fire-and-forget (`runCpuTest()` etc. without await/catch) ⇒ unhandled rejections, no user feedback | Await/`.catch` every stage; route rejections to `onError` |
| M32 / P-L3 | `vite.config.js`: COOP/COEP dev-only (blocks future SAB/WASM-threads; `preview` has no headers); dev COEP blocks cross-origin Google Fonts; `base: '/nebula-ausp/'` hardcoded (repo rename silently breaks build) | Self-host fonts; derive `base` from env; document SAB hosting requirement |
| M33 (server robustness) | `db` module-level pattern fragile; NaN params → 500; no `process.env.PORT`, graceful shutdown, `db.close()`, compression, request logging, helmet; fractional scores in INTEGER column; `system.*` untype-validated | See S-H3 remediation + infra Phase I2 |
| M35 | Magic constants duplicated across files (STRIDE 6 vs 7-style divergence risk, consumed sentinels 99998/99999, `readyForBenchmark` 5000, `DEBUG_LEADERBOARD` triplicated) with no test protection | `src/core/constants.js` shared module; cross-file agreement tests |

### Medium Priority Issues (Nice to Fix)

#### Technical debt — dead code & waste
| ID | Item | Note |
|----|------|------|
| M3 / A19 | `initializeParticles()` never called (`main.js:168-201`) | Vestigial bootstrap; worker self-seeds on `init` |
| M4 / A18 / P-M7 | Dead worker allocations: `accelerations` (6 MB, never touched), `masses` (2 MB, written never read in forces), `markConsumed` (never called) | ~8 MB pure waste per session; misleading physics code |
| M5 / A15 / P-L2 | Star twinkle dead code: `updateStars` reads a `color` attribute never set; called every 100 ms for zero effect; `PointsMaterial` lacks `vertexColors` | Remove timer/call or implement properly |
| M15 / A28 | Unused destructures/fields/imports: `gui`, `stars` (main.js:32), `_tempVector2` (1293), `anisotropyExt` (scene.js:31-34), `benchmark.physicsWorker` (66), jet `initialLifetime` (1526), `path` import (server.js:3), `ConvolutionShader` import (GodRaysShader.js:12); Vite scaffold leftovers `src/counter.js`, `src/javascript.svg` (A3); dead `public/leaderboard-data.json`; 1.18 MB `NebulaLogo.png` + 1 MB `screenshot.png` copied into every deploy | Delete or wire up |
| M16 / A2 | Orphaned shader modules `GodRaysShader.js` (172 lines) + `ConvolutionShader.js` (71 lines), never imported | ~243 lines dead source (tree-shaken from bundle, clutter in tree) |
| M17 | `FilmShader.grayscale` uniform hard-set to 0, no GUI control; declared `bool` but fed numbers | Dead uniform path; delete or control |
| M18 | `VignetteShader` carries large commented-out alternative implementation | Decide or delete |
| M30 / A32 / P-M8 | Jet system: 8,000 objects allocated, 1,500 used; `visibleJetParticles` always equals cap ⇒ constant `setDrawRange` | Allocate 1,500; drop pointless variable/call |
| M21 / P-M9 | No cleanup/teardown anywhere: worker never terminated, geometries/materials/render targets never disposed, no `pagehide` handling | Add teardown path; delete `starRenderer` |
| M27 / A35 | Event-horizon radius (≈1357 at max BH mass) exceeds visible accretion disk (outer 400) ⇒ particles consumed in empty space | Reconcile scales |
| M28 / A36 | UI promises "Extreme (Collisions)" but **no collision detection exists** (it's neighbor intensity + turbulence) | Fix copy or implement; misleading product promise |
| M29 | "Consumed" metric is per-step, not cumulative, vs UI label implying running total | Clarify semantics |

#### Technical debt — metrics & measurement honesty
| ID | Item | Note |
|----|------|------|
| M6 / A24 | `physicsCpu` measures worker round-trip (message latency + step + main-thread render); `renderTime` measures JS command submission, not GPU execution | Relabel honestly or instrument correctly |
| M7 / A29 | Fixed-timestep accumulator is a no-op (loop only decrements; worker self-times) | Delete or implement |
| M9 | FPS metric broken on first frame (`lastTime` starts 0 ⇒ ≈0 FPS sample can enter benchmark metrics); declared `smoothing: 0.9` never used | Seed `lastTime`; use or delete smoothing config |
| M11 / A34 | `connection` field type switches string→object; `cpuHyperthreading = hardwareConcurrency > deviceMemory` is dimensionally meaningless yet logged as fact | Consistent typing; remove nonsense heuristic |
| M22 / A33 | `mainGui.show(mainGui._hidden)` — private lil-gui internals; breaks silently on library updates | Track visibility manually; public `show()`/`hide()` |
| M23 / S-L4 | `alert()` for user-facing errors (main.js:421, 523, 592) — blocking, mobile-hostile, leaks error context | Use existing modal/toast system |
| M25 | `calculateTrimmedMean` spreads arrays into `Math.min/max` (stack-overflow risk on large arrays) | Use reduce |
| M26 | `log.js` download revokes object URL synchronously after `click()` — can cancel download in some browsers (notably Firefox) | Defer revocation |

#### Security / CI / privacy (medium)
| ID | Item | Note |
|----|------|------|
| S-M1 | `express.json()` with no explicit body-size limit (relies on 100kb default; body-parser advisories cover limit bypass) | `limit: '10kb'` |
| S-M2 | CI uses `npm install`, not `npm ci` — lockfile integrity not enforced | `npm ci` |
| S-M3 | No Dependabot config; **Dependabot alerts disabled at repo level** (API 403) — systemic reason S-H5 persists | Enable alerts + `dependabot.yml` |
| S-M4 | Actions tag-only pinned (`@v4` etc.), `sha_pinning_required: false`; no test/lint gate; no `timeout-minutes` | SHA-pin; add gate; timeout. (Positive: workflow `permissions` correctly minimized.) |
| S-M5 | CI retry loop masks total install failure (final `sleep 10` exit status = 0 ⇒ "Install" step reports success despite zero successful installs) | `exit 1` after loop |
| S-M6 | `workflow_dispatch` allows manual deploy from arbitrary branches (bypasses push-to-main review point) | Restrict dispatch to default branch |
| S-M7 | **Privacy: system-fingerprint collection without consent notice** — GPU/CPU/OS/browser/resolution/timezone/language/connection + WebGPU/WebGL fingerprints collected and (intended to) published; no disclosure, no consent step; downloadable log embeds full UA + capability set | Consent/privacy disclosure before submission; minimize fields; document what is published |
| S-M8 | `public/leaderboard-data.json` tracked despite `.gitignore`; fabricated demo scores shipped to production | `git rm --cached`; reconcile ignore rules |
| M31 / A31 | Git hygiene: `dist/screenshot.png` + `public/leaderboard-data.json` tracked despite ignore rules; large binaries in repo; root package name stale | `git rm --cached`; rename; move doc images out of `public/` |
| M34 / A26 | **Phantom "Phase 3" Rust/WASM documentation** (`RUST_SETUP.md` entire; `profiler.js:138,157` comments) — no Rust tooling, no wasm artifacts anywhere | Either build it (Phase 5) or remove docs/comments to stop misleading contributors |
| P-M10 | No SQLite WAL mode (default journal blocks readers during writes) | `PRAGMA journal_mode=WAL; synchronous=NORMAL` |
| P-M11 | `getStatistics` full-table scan, unauthenticated, uncached (6 aggregates incl. two `COUNT(DISTINCT)`) | Cache/invalidate on insert; rate-limit |
| P-M12 | Duplicate route + inlined SQL = perf-optimization drift risk (fix one copy, miss the other) | Dedupe (with M1/M2) |
| P-M13 | ~2.2 MB unused images copied into every deploy | Move to `docs/` or delete; untrack |
| P-M14 / S-L2 | `package.json` (full dependency manifest) bundled into client JS — size + dependency-inventory leak | Inject only `version` via build-time define |
| P-M15 | Two perf-graph canvases fully redrawn every frame (~1000 canvas ops + 2 gradient allocs + 2 `measureText` per frame) | Throttle to 10–15 Hz; cache gradient + text widths |
| P-M16 | Jet update: constant `setDrawRange` + inflated 8k loop bound every frame | Remove constant call; allocate only used particles |
| P-M17 | No caching/ETag/compression on any endpoint (leaderboard top-N is highly cacheable yet re-queried + re-transferred every load) | `Cache-Control`, `ETag`/304s, `compression()` |
| P-M18 | Hardcoded localhost makes production API latency undefined (feature dead) — blocks all caching work | Fix API base first (C3) |
| M14 | `ui.js` references DOM elements that never exist (`spec-cpu`, `spec-gpu`) ⇒ permanently null; legacy render path dead | Delete dead refs + path |
| L4→(M) | Benchmark log entries unstyled: `main.js:707` emits `log-entry log-${level}` but CSS defines only `.log-message*` | Add matching CSS rules |

### Low Priority / Informational

| ID | Item |
|----|------|
| L1 | `leaderboard.js` fetches only default top-10; full-leaderboard page has no pagination/limit control despite server supporting 100 |
| L2 / A4 | Broken favicon `/nebula-ausp/vite.svg` (exists only in fresh copy); `index.html` has no favicon link (implicit 404) |
| L3 | Trailing whitespace after `</html>` in `leaderboard.html` |
| L5 | `renderSystemInfo(systemCapabilities, ui, log)` params shadow module-level globals |
| L7 | Nebula count hardcoded as `3` in arrays/loops; should be derived |
| L8 | `if (stage.avgFps)` skips legitimate `0` values (falsy check on numbers) |
| L9 | UA fallback regex mishandles Safari `Version/` token and modern Firefox ⇒ `browserVersion` can be wrong |
| L10 / S-L2 | `package.json` import bundles full manifest (info leak; see P-M14) |
| L11 | `'initialized'` message calls `renderLoop()` with no guard — duplicate message would start a second rAF loop |
| L12 | `calculateTrimmedMean` silently falls back to plain mean below 20 samples — document or unify |
| L13 | Naming inconsistency: `logFunc` vs `logMessage`; `stats`/`metrics`/`results` triplicity |
| L15 | Stray leading-space indentation in `physics.worker.js:259-264` |
| L16 | `index.html`: no meta description, no theme-color, external font without preconnect |
| S-L1 | `.gitignore` omits `.env*`, `*.pem`, `*.key`, `credentials*`, broad `*.sqlite*` (preventive — no secrets present) |
| S-L3 | Google Fonts cross-origin without SRI/preconnect (minor supply-chain/tracking surface) |
| S-L5 | DEBUG flags (`DEBUG_LEADERBOARD`, `ENABLE_VERBOSE_LOGS`) compile-time-false but triplicated without shared config — a future edit could enable one and leak request bodies |
| P-L1 | Per-frame `THREE.Frustum` + `Matrix4` allocations directly under a "reduce GC" banner (hoist them) |
| P-L3 | Hardcoded Vite `base`; COOP/COEP dev-only (see M32) |
| P-L4 | Per-insert rank query adds write latency (overlaps P-H7) |
| A3 | Dead `src/counter.js` + `src/javascript.svg` Vite scaffold leftovers |
| **S-I1 (positive)** | **SQL injection: NOT vulnerable** — every query parameterized. **No secrets found** in source/history/workflow. `leaderboard.db` correctly untracked. Workflow permissions minimized. Worker uses transferables (avoids SAB/COOP-COEP attack surface). Preserve all of these. |
| **P-I1/I2/I3/I4/I5/I6/I7 (positive)** | Strengths to preserve: transferable zero-copy ping-pong; `DynamicDrawUsage`; pre-allocated staging arrays; distance-squared checks + LOD + frustum culling; `renderOrder` discipline; ring-buffer perf graphs + EMA; `MAX_DT`/speed clamps + softened gravity; sparse neighbor sampling (not naive O(n²)); correct DB indexes + idempotent init; parameterized queries; multi-page build splitting; separate 5 KB worker chunk; tree-shaken orphans; debounced particle slider; cached DOM refs. |
| GitHub health (positive) | Clean working tree; main == origin; single HTTPS remote; no stale branches; zero issue/PR backlog hygiene problems; secret scanning clean (0 alerts); live site HTTP 200; Pages correctly wired to workflow deploys. |

---

## DETAILED ANALYSIS

### 1. Code Quality Assessment

**Source:** `code_quality_report.md` (314 lines), `anomalies.md` (36 anomalies).

**Verdict:** Real performance engineering in rendering/worker code, undermined by serious correctness and security defects in both headline features, plus a large dead-code surface.

**Key patterns found (positive):**
- Buffer ping-pong with transferables (zero-copy handoff), instanced particles with `DynamicDrawUsage`, distance/frustum LOD culling, ring-buffer perf graphs, debounced sliders, renderOrder discipline, parameterized SQL throughout.

**Key anti-patterns found:**
1. **Ad-hoc RPC protocol** — `stateChanged` flag + single `resolveStateUpdate` slot + piggy-backed messages, no ids, no timeouts, shared resolver (C5). A request/response protocol with correlation ids would fix C5, M24, and the reset/benchmark race in one stroke.
2. **Three sources of truth** for particle count/mass/quality (`simState`, `BenchmarkController.currentParticleCount`, worker's `currentParticleCount`) that can diverge (H7, H8).
3. **No shared constants module** — stride, sentinels, thresholds, debug flags duplicated across files with no compiler/test protection (M35).
4. **Under-specified contracts** — `createScene` return object doesn't expose what the benchmark needs (nebula meshes, individual passes) (C2); benchmark↔simulation coupling via callbacks with hidden state.
5. **Asymmetric validation** — server trusts nothing about `system` field types/name content/score integrality; client trusts server ranks and does no display sanitation (C1 vs M33). A shared schema module closes most of the gap.
6. **Zero automated verification** — no tests, no lint, no CI checks; `deploy.yml` runs install+build only (§5.6 of the report).
7. **Massive dead-code surface** — entire divergent project snapshot, orphaned shaders, dead WebGL context, dead worker allocations, dead UI references, phantom documentation.

**Recommended remediation order (from source report):** C1 → C3+H1+H2 → C2+H3+M13+H4/H5 → C4+C5+M24 → dead-code/slider/ghost-particle cleanup → git/vite/server/docs hygiene → ESLint + smoke tests before further feature work.

### 2. Security Audit Results

**Source:** `security_audit.md` (226 lines).

**Vulnerability assessment:**

| Severity | Count | Exploitable today? |
|---|---|---|
| CRITICAL | 2 (S-C1 stored XSS; S-C2 negative-limit dump) | S-C1 **yes (live Pages)**; S-C2 latent (API unhosted) |
| HIGH | 6 (CORS/rate/auth; localhost exfil; input validation; no CSP/helmet; 27 dep vulns; no API hosting) | S-H2, S-H4 **yes**; S-H5 build-time **yes** |
| MEDIUM | 8 (body limit; npm install; no Dependabot; CI pinning/gate/timeout; retry loop; dispatch branches; privacy consent; tracked demo data) | Most **yes** |
| LOW | 5 + positives | Preventive/minor |

**The complete live attack chain (why Phase 1 is urgent):** wildcard CORS (S-H1) lets *any* website silently POST a `<img src=x onerror=…>` name (no validation, S-H3) → stored verbatim (database.js) → rendered via `innerHTML` (S-C1) → no CSP blocks the inline handler (S-H4) → payload executes in every visitor's browser on the public leaderboard, persistently. Separately, every production submission POSTs the user's full system fingerprint to the visitor's own port 3000 (S-H2).

**Dependency exposure:** `npm audit fix` (non-breaking) clears the runtime advisories (`proxy-addr` critical, `body-parser`, `path-to-regexp`, `qs`) and most build-toolchain ones. The residual `sqlite3` chain (`tar` critical, breaking v6 major bump) needs a deliberate tested upgrade. Because CI runs `npm install` (not `ci`) with no Dependabot, exposure is unmonitored and re-introduced on every deploy.

**Positive findings to preserve:** no SQL injection (all parameterized); no secrets in source/history; `leaderboard.db` untracked; workflow permissions minimized; transferable-buffer model avoids SharedArrayBuffer/COOP-COEP attack surface.

### 3. Performance Analysis

**Source:** `performance_audit.md` (358 lines).

**Structural ceilings (quantified):**
- **Serialization (P-C1):** frame ≈ T_physics + T_render, not max() — ~2× budget waste. Double-buffering (two ArrayBuffer pairs) is the deployment-safe partial-overlap fix; SAB requires a header-capable host (impossible on Pages).
- **Over-allocation (P-C2/P-H6):** ~20 MB worker (8 MB dead) + ~44 MB GPU for counts 5.5–6× above anything ever drawn. Fixing to 150k ceiling: −12 MB worker, −31 MB GPU, smaller transfer buffer.
- **Neighbor field (P-H5):** ~8.6M checks/step at 120k particles — hard ceiling on complex/extreme quality; and the most expensive mode delivers the least real physics (no collisions despite UI copy).
- **Fill rate (P-H2/P-H3/P-H4):** unclamped dpr (4–16×) × ~13 post passes × 3 per-pixel simplex nebula layers.
- **Main-thread DOM churn (P-H9/P-H10/P-M15/P-M16):** innerHTML 60×/s + 6 metric writes + 2 full graph redraws + constant setDrawRange, all in the hot loop.
- **Bundle (P-H8):** 149 KB gzip with no vendor split ⇒ cache-bust on every app change.
- **DB (P-H7/P-M10/P-M11):** ROW_NUMBER per query/insert, no WAL, uncached unauthenticated stats full-scan.

**Optimization roadmap (from source report):**
- **Tier 1 (small, isolated, large payoff):** clamp dpr ≤ 2; drop MAX_PARTICLES to real ceiling + delete dead arrays; stop per-frame innerHTML/metric/graph rebuilds (throttle 4–10 Hz); delete dead `starRenderer` + star-twinkle timer.
- **Tier 2 (moderate):** remove wasted `antialias`; billboard/points particles (~10× triangle reduction); real post-processing isolation + fewer nebula layers; hoist `cbrt`/`noise` closure out of particle loops; COUNT(*)-based rank + WAL + cached stats + deduped routes; `manualChunks` + `build.target` + remove unused images + unbundle `package.json`.
- **Tier 3 (architectural):** double-buffer overlap; spatial hashing for neighbor field; worker error reporting + full teardown lifecycle; fix API base then add caching/ETag/compression; ghost-particle count shrink.

### 4. Feature Expansion Opportunities

**Source:** `feature_expansion_plan.md` (265 lines).

**Core value proposition (verified in code):** *Nebula AUSP tells you, in one number and one beautiful picture, whether your CPU, your GPU, or both are the bottleneck — without installing anything.* Pillars: zero-install accessibility, adaptive fairness (Max-Q), bottleneck attribution (the only in-browser diagnostic that explains *why*), spectacle as distribution.

**Competitive conclusion:** the browser-benchmark niche has two poles — browser-engine benchmarks (BrowserBench: measures the browser, not the machine) and native hardware benchmarks (3DMark: measures the machine, requires install). **Nebula is the only fetched-verified project attempting machine-level profiling with zero install and a visual workload.** Strategy: own "one link, one score, one picture" and clone 3DMark's comparison/Hall-of-Fame mechanics. WebGPU is now mainstream (~88% global; Safari 26+; Firefox not supported ⇒ capability gating mandatory).

**Prioritized feature roadmap (consolidated):**

| Priority | Items | Rationale |
|---|---|---|
| **P0 — unlock the vision** (~1–2 wks) | 0.1 Configurable API base + deployed backend (Workers/D1 or Express-on-Fly); 0.2 Duplicate-route fix + rate limiting + score sanity ranges; 0.3 Store per-stage results in DB; 0.4 Mobile CSS pass (zero `@media` queries today); 0.5 JSON export + schema version | 0.1 is the hard blocker for everything social; mobile is the most viral-possible audience; per-stage storage is prerequisite for percentiles/dashboard |
| **P1 — differentiators** (~2–4 wks) | 1.1 Bottleneck-intersection visualization; 1.2 Stage-registry refactor of BenchmarkController; 1.3 Memory-bandwidth + OPFS disk stages; 1.4 Post-run results dashboard; 1.5 Percentile scoring; 1.6 Share card (PNG + Web Share API) + deep links; 1.7 PWA offline + self-hosted fonts + score outbox | 1.2 is the single most important architectural change — converts every future benchmark type from a rewrite into an addition; 1.1 converts the best idea into the best screenshot |
| **P2 — flagship** (~1–2 mo, capability-gated) | 2.1 WebGPU GPGPU compute stage (+ `timestamp-query` true GPU timing); 2.2 Rust/WASM SIMD physics stage (single-threaded, per RUST_SETUP.md); 2.3 i18n scaffold + first 2 locales; 2.4 Accessibility pass; 2.5 Profiler "readiness report card" UI (data already collected, just not surfaced) | WebGPU before Rust (broader reach, zero new toolchain); 2.5 is a free differentiator |
| **P3 — community & growth** (ongoing) | Embeddable widget/iframe API (cite-flywheel), run attestation/verified badges, hardware-pairing database, accounts, AI-inference stage (option value only), celestial events/sound design | Anti-abuse (0.2) is not optional before 1.5/1.6 ship — UserBenchmark's reputation collapse is the cautionary tale |

**Explicitly rejected/deferred:** alternative physics workloads (dilutes brand); accounts/auth now (burden without traffic); AI/ML inference now (heavy deps, poor effort-to-distinction ratio); migrating rendering to Three.js WebGPURenderer (composer stability is a hard-won lesson — keep WebGPU additive).

**Rust/WASM feasibility verdict:** FEASIBLE and well-scoped as written, with caveats — toolchain path correct (rustup → wasm-pack → wasm32-unknown-unknown, integrates with Vite); `simd128` safe to target (baseline in all relevant browsers; `profiler.js` already detects `hasWasmSIMD`); **threads NOT viable on GitHub Pages** (SAB → COOP/COEP impossible) so single-threaded must stay; keep the Rust kernel minimal (dual-implementation drift cost); CI needs rust toolchain + caching; lazy-load the bundle (~50–200 KB), never in the critical path; "JS vs WASM comparison" is marketing stretch-goal, not the deliverable. **Sequencing: WebGPU compute stage before Rust/WASM.**

### 5. Testing & Infrastructure Gaps

**Source:** `testing_infrastructure_report.md` (298 lines).

**Verdict: ZERO tests — exhaustively confirmed.** No `*.test.*`/`*.spec.*` files (root or fresh copy), no test directories, no test configs, no `test` script, no test runner/coverage/DOM/E2E devDependencies, no CI test job. The audit already found measurement-correctness defects (C2, H3, H4, M13) that a basic test suite would have caught. **Testing is not a nicety here — it is the product's core guarantee.**

**Test-surface map (testability):** `log.js` High (pure logic); `database.js` High (all functions take `db` as parameter — in-memory sqlite works with no refactor); `benchmark.js` Medium (state machine + scoring are the product; needs fake timers + extraction of `calculateTrimmedMean`/search); `profiler.js` Medium (needs mock WebGL/`navigator.gpu`); `physics.worker.js` Low as-is (needs physics-core extraction); `server.js` Low as-is (needs `createApp(db)` factory export); `ui.js` Medium (jsdom); `scene.js`/`main.js`/`leaderboard.js` Low (E2E-level). Total ~4,413 LOC — **delete `nebula-ausp-fresh/` before any test investment** (testing a doomed fork doubles the surface).

**Framework recommendations:**
- **Vitest** (decisive over Jest): native ESM matching the Vite 7 `"type": "module"` stack with zero transform config; shares `vite.config.js` resolution; native `worker_threads` environment for the physics worker; built-in jsdom/fake-timers/snapshots/`@vitest/coverage-v8`.
- **Playwright Test** (over Cypress): WebGL-in-CI is the deciding factor (headless Chromium + SwiftShader); real WebKit for cross-browser score comparability (the UA parser is already Safari-broken); trace viewer for flaky timing-sensitive runs.
- **Supertest** for API tests — prerequisite (non-negotiable): `server.js` exports `createApp(dbPath)` with `listen` behind an entry-point guard.

**Recommended testing strategy (phases):**
- **T0 (~1 day) — testability prerequisites:** delete fresh copy; server app-factory; extract `calculateTrimmedMean` + max-Q search as pure functions; extract physics pure functions → `physics_core.js`; create `src/core/constants.js`; install Vitest/coverage/jsdom/supertest/Playwright + scripts + config.
- **T1 (~1–2 days):** core unit tests (`log.js`, `database.js`, `profiler.js`) — locks in M12, H2/A21, M25, M10/A22, M11, L9, M33. ~35–40 tests. **First CI gate.**
- **T2 (~2–3 days):** benchmark core — state machine transitions, max-Q search floor (H3), invalid-run path (H4/H5), low-FPS behavior (M13), async-chain catches (M24), post-fix stage isolation (C2). ~20 tests. The product's headline guarantee.
- **T3 (~1–2 days):** API integration via Supertest — all routes, validation matrix, limit clamping, XSS-input rejection, NaN→400. ~20 tests. Deploy blocked on this suite.
- **T4 (~2–3 days):** worker & communication — **reset-protocol timeout/race (C5) is the single most important stability test in the project**; worker error path (C4); handshake/sentinels; physics-core math. ~15–20 tests.
- **T5 (~3–5 days):** E2E Playwright — benchmark happy path (fast-mode hook), invalid-run UX, worker-crash resilience, leaderboard XSS regression, API-base config regression. 8–12 flows; nightly + pre-release cadence (WebGL boot + multi-stage benchmark is minutes-scale).
- **T6 (~1–2 days, interleaved):** UI components — `createUI` wiring, bhMass mapping pure functions (H7), dead-reference cleanup, log-class CSS.

**Coverage targets:** `src/core/**` ≥ 70% line by end of T4; `server.js` 100% route coverage by end of T3; repo-wide % explicitly *not* a goal (Three.js-heavy files belong at E2E level). Total estimate: ~90 unit/integration + ~10 E2E, roughly 2–3 focused weeks, useful CI gate live after T1 (~1 week).

**Infrastructure gaps (itemized):** lint/format ABSENT (ESLint flat config + Prettier); type checking ABSENT (pragmatic: `jsconfig.json` + `checkJs`/`strict` scoped to `src/core/**` + `server.js`, `tsc --noEmit` as CI gate — JSDoc captures ~80% of value at ~10% of cost; full TS migration optional/later); pre-commit hooks ABSENT (husky + lint-staged + commitlint; conventional style already exists in history without enforcement); dependency automation ABSENT (alerts disabled); CI quality gates ABSENT + 1 real bug (retry loop) + `npm install` vs `ci` + **Node 20 EOL (April 2026) vs Node 26 local, no `engines`/`.nvmrc`** (sqlite3 native prebuilds lag newest Node majors — real breakage vector); env configuration ABSENT (hardcoded API base/PORT, triplicated debug flags, no `.env` support, hardcoded Vite `base`); database management schema-only (no migrations/versioning/seed/reset/backup — any schema change for the C1/H5 fixes has no migration path).

### 6. GitHub Repository Health

**Source:** `github_health_report.md` (135 lines).

**Repository state:** PUBLIC, unarchived, 0 forks, default branch `main`, issues+wiki enabled, **homepage empty, no topics**, 1 star, license detected as **"Other"** despite verbatim GPL-3.0 local file (file likely modified), **zero GitHub Releases** despite a `chore: release v0.9.21-alpha` commit, **dormant ~13 months** (last push 2025-11-09). Working tree clean, main == origin, single HTTPS remote, clean two-branch layout (main + gh-pages), zero open issues/PRs ever (all work lands directly on `main` — no PR review gate).

**CI/CD status:** functional but dormant. Live site `https://madgoathaz.github.io/nebula-ausp/` → HTTP 200, Pages `built` via workflow. **0 visible Actions runs — retention expiry, not a broken pipeline** (deployment records prove runs as recently as 2025-11-09 for current HEAD; ~90-day retention aged records out; last activity ~13 months ago). README build badge renders stale/neutral against zero runs.

**CI/CD findings (one real bug + gaps):**
1. **BUG:** npm-install retry loop masks total failure — `for i in 1 2 3; do npm install && break || sleep 10; done` exits 0 (final `sleep`) even when all three installs failed; build then fails with misleading "vite: not found". Fix: `exit 1` after the loop.
2. No pre-deploy validation of any kind (no lint/typecheck/test/build smoke) — regressions ship straight to the live demo.
3. `npm install` instead of `npm ci` despite committed lockfile.
4. No `timeout-minutes` (default 360).
5. Actions pinned to major tags only; `sha_pinning_required: false`.
6. Node 20 in CI (EOL April 2026) vs Node 26 locally; no `engines`/`.nvmrc`.
7. Second competing deploy path (`package.json` `deploy` script) — internally inconsistent, never run by CI; historically manual `gh-pages` pushes (authored by human account `ghazlett`) and Actions deploys have coexisted, muddying deploy provenance.
8. Mixed/broken badge mechanics (cosmetic).

**Security posture:** secret-scanning clean (0 alerts). **Dependabot alerts DISABLED** (API 403), no dependabot/renovate config — with 27 open advisories and zero update automation, dependency drift is unmonitored (the systemic reason S-H5 persists).

**Recommendations (priority order):** fix retry loop → enable Dependabot alerts + config → `npm ci` → minimal test/lint job before deploy → restore/replace badge, set `homepageUrl` + topics → normalize LICENSE for GPL-3.0 detection, cut a real Release for v0.9.21 → `git rm -r --cached dist/`.

### 6.0 Codebase Structure (consolidated — no standalone `codebase_structure.md` exists)

```
nebula-ausp/  (v0.9.21; package.json name is stale: "nebula-ausp-fresh")
├── index.html                  # Main app page (no favicon link; external Google Fonts)
├── leaderboard.html            # Leaderboard page (broken favicon ref)
├── server.js                   # Express 5 + SQLite API (never deployed; duplicate route; auto-boots)
├── vite.config.js              # 2-entry build; base '/nebula-ausp/' hardcoded; COOP/COEP dev-only
├── package.json                # scripts: dev, dev:api, dev:full, build, preview, deploy, server
├── RUST_SETUP.md               # Phantom "Phase 3" docs (no Rust anywhere)
├── PROJECT_NEBULA_GUIDE.md     # Claims SAB usage (§4.2) that code does not implement (doc drift)
├── src/
│   ├── main.js                 # 1,558-line orchestrator: animate loop, worker messaging, presets, submission
│   ├── leaderboard.js          # Leaderboard page script (XSS sink at :26-32)
│   ├── core/
│   │   ├── benchmark.js        # 511-line 4-stage state machine + Max-Q search + scoring v1
│   │   ├── database.js         # SQLite layer (schema, CRUD helpers; 3 helpers dead)
│   │   ├── log.js              # .log export: session, events, per-stage stats
│   │   └── profiler.js         # Capability detection (WebGPU/WebGL/WASM/SIMD probes; WebGPU path broken)
│   ├── physics/
│   │   └── physics.worker.js   # 615-line N-body worker: 3 quality modes, accretion, transferable ping-pong
│   └── components/
│       ├── scene.js            # 320-line Three.js scene: BH, disk, jets, 3 nebula shells, stars, dead starRenderer
│       ├── ui.js               # lil-gui + DOM controls (bhMass slider remap conflict)
│       ├── FilmShader.js / VignetteShader.js / GodRaysShader.js (orphan) / ConvolutionShader.js (orphan)
│       └── counter.js, javascript.svg   # Vite scaffold leftovers
├── public/                     # NebulaLogo.png (1.18 MB, unused by app), screenshot.png (unused), leaderboard-data.json (dead)
├── nebula-ausp-fresh/          # DIVERGENT STALE PROJECT SNAPSHOT (tracked; delete per H9)
├── .github/workflows/deploy.yml  # Only workflow: install(retry-loop bug) → build → Pages; no gates
└── leaderboard.db              # 28 KB, correctly gitignored, no migrations
```

**Key architectural facts:** ~4,413 LOC application code; worker↔controller↔scene separation is clean (the codebase is modular); state machine is stage-oriented (stage registry is a natural refactor); profiler already collects everything a "readiness report card" needs; CSS is 406 lines with **zero `@media` queries** (desktop-only); no PWA/service worker; no tests/lint/CI checks.

---

## PHASED RECOMMENDATIONS

### PHASE 1: CRITICAL FIXES (Week 1–2)

**Goal:** close the live attack chain, stop production breakage, eliminate silent-freeze failure modes, fix CI correctness. Everything here is small, isolated, and high-payoff.

**Immediate security fixes:**
1. **C1/S-C1/A6 — Kill the stored XSS:** `textContent`/`createElement` rendering in `leaderboard.js`; escape `name`/`gpu`/`date`/`system.*` sinks everywhere (incl. `renderSystemInfo`); server-side name validation (length ≤ 50, printable charset, reject/strip `<>&` and control chars).
2. **S-H4 — Add CSP + security headers:** CSP meta tag for the static Pages build (`default-src 'self'`; allow-list or self-host fonts); `helmet()` server-side; `X-Content-Type-Options`, `Referrer-Policy`, frame guards.
3. **C3/S-H2/A9 — Configurable API base:** `import.meta.env.VITE_API_URL` shared by `main.js` + `leaderboard.js`; dev default `http://localhost:3000`; **gate the leaderboard UI client-side when the API is unreachable** (until Phase 2 hosting decision lands).
4. **S-H1/H1 — CORS allow-list + rate limiting:** restrict CORS to deployed origin(s); `express-rate-limit` (per-IP, tighter on POST).
5. **S-C2/H2/A21 — Clamp `limit`:** `Math.max(1, Math.min(finite(limit) ? limit : 10, 100))` on every read endpoint.
6. **S-H5 — `npm audit fix`** (non-breaking: clears `proxy-addr`, `body-parser`, `path-to-regexp`, `qs`, most build toolchain); schedule the tested `sqlite3` v6 upgrade (breaking) as a Phase 2 task.
7. **S-M1 — `express.json({ limit: '10kb' })`**; **S-H3 partial:** 400-on-NaN params, integer score + bounds, `system.*` type checks (full shared schema in Phase 2).

**Critical bug fixes:**
8. **C4/A10/P-M6 — Worker error channel:** try/catch in worker `onmessage` → post `{type:'worker_error'}`; `physicsWorker.onerror` in main; in-page error surface; deliberate loop stop.
9. **C5/A11 — Reset protocol:** per-request resolver with correlation ids; timeout that rejects and clears `particleResetInProgress`; mutual exclusion sandbox-reset vs benchmark state change.
10. **H9/A5 — Delete `nebula-ausp-fresh/`** from the repo (archive to a branch); fix root `package.json` name. (Prerequisite for every Phase 2 surface.)
11. **M1/A1 — Delete duplicate `/leaderboard` route**; fix route comments.
12. **CI bug (S-M5) — fix retry loop** (`exit 1` after exhaustion) or replace with `npm ci` alone.
13. **S-M2 — Switch CI to `npm ci`.**
14. **S-M3 — Enable Dependabot alerts** (repo settings, owner action) + add `.github/dependabot.yml` (weekly, npm + github-actions, grouped).
15. **S-M6 — Restrict `workflow_dispatch` to the default branch**; add `timeout-minutes: 15`.
16. **M31/A31 — `git rm --cached dist/ public/leaderboard-data.json`**; broaden `.gitignore` (S-L1: `.env*`, `*.pem`, `*.key`, `credentials*`).

**Breaking issue resolution:**
17. **H10/S-H6 decision (must be made this phase even if implemented in Phase 2):** host the API (Fly/Railway/Render/Cloudflare Workers) vs explicitly retire/flag-off the leaderboard in the static build. This gates C3's production fix, API-test meaningfulness, and the whole leaderboard security posture.
18. **M34/A26 — Resolve phantom Rust docs:** keep `RUST_SETUP.md` but mark it explicitly as *aspirational Phase 5, not current*, or move to `docs/`; remove "Phase 3" comments from `profiler.js` or align them.

**Phase 1 exit criteria:** no XSS sink reachable on live site; production client never contacts `localhost:3000` unless configured; worker crash produces a visible error, not a freeze; reset protocol has timeout + no cross-resolver race; CI install step cannot report false success; fresh snapshot gone; hosting decision recorded.

### PHASE 2: FOUNDATION HARDENING (Week 3–4)

**Goal:** make the codebase verifiable and the build reproducible before any feature work. Merge testing (T-phases) and infrastructure (I-phases) sequences per the testing report's global order.

**Testing infrastructure setup:**
1. **T0 (~1 day):** server `createApp(db)` factory + entry-point guard; extract `calculateTrimmedMean` + max-Q search as pure functions; extract physics pure functions → `src/physics/physics_core.js`; create `src/core/constants.js` (STRIDE, sentinels, thresholds, API base, debug flags — kills M35/S-L5); install Vitest + `@vitest/coverage-v8` + jsdom + Supertest + Playwright; scripts `test`, `test:unit`, `test:api`, `test:e2e`, `test:coverage`; `vitest.config.js`.
2. **T1 (~1–2 days):** unit tests for `log.js` (session-ID consistency M12, single `complete` H4, trimmed-mean edges M25/L12), `database.js` (in-memory sqlite: negative-limit clamp regression H2/A21, insert validation, NaN→null), `profiler.js` (mock renderer; **spec-compliant `requestAdapterInfo` mock that fails against current code = living spec for M10/A22 fix**; connection type consistency M11; UA regex L9). ~35–40 tests. **First CI gate: `test:unit` blocks deploy.**
3. **T3 (~1–2 days):** Supertest API integration — all routes, validation matrix, limit clamping, XSS-input rejection (server half of C1), NaN→400, single route binding. ~20 tests.

**Code quality tooling:**
4. **I1 (~1–2 days):** ESLint flat config (`@eslint/js` recommended + vitest plugin) + Prettier via `eslint-config-prettier`; one-tree format commit; `npm run lint`/`lint:fix`; `jsconfig.json` with `checkJs`/`strict` scoped to `src/core/**` + `server.js`; `npm run typecheck` (`tsc --noEmit`) as CI gate; husky + lint-staged + commitlint (conventional style already in history); `prepare` script.
5. **CI pipeline:** new `ci` job (lint → typecheck → unit → api → build); `deploy` `needs: ci`; branch protection on `main` with required checks; SHA-pin actions (or enable `sha_pinning_required`); `engines: node >=22` + `.nvmrc` + bump CI Node 20→22 (EOL drift with sqlite3 prebuilds).
6. **I2 (~2–4 days):** env wiring — `VITE_API_URL`, `PORT` (`process.env.PORT || 3000`), `DB_PATH`, `.env.example`, shared config module; server robustness — request logging, graceful shutdown (`db.close()`), compression; **database migrations** — `data/migrations/` + `db:migrate`/`db:reset`/`db:seed` scripts (prerequisite for C1/H5 schema changes); fix the `deploy` script incoherence (single release path).

**Performance optimizations (Tier 1 — small, isolated, large payoff):**
7. **P-H2:** clamp `setPixelRatio(Math.min(devicePixelRatio, 2))` (one line; big hi-dpi win).
8. **P-C2/P-H6/P-M7:** drop `MAX_PARTICLES` to real ceiling (120k–150k); delete dead `accelerations`/`masses`/`markConsumed` (−8 MB); resize GPU instanced buffers to render cap (−31 MB).
9. **P-H9/P-H10/P-M15:** stop per-frame `innerHTML`/metric/graph rebuilds — text nodes for timers, throttle metrics 4–10 Hz, graphs 10–15 Hz, memory ≤ 1 Hz.
10. **P-M2/P-L2:** delete dead `starRenderer` + dead star-twinkle timer.
11. **P-H7/P-M10/P-M11/P-L4:** `COUNT(*)+1` rank instead of `ROW_NUMBER`; `PRAGMA journal_mode=WAL; synchronous=NORMAL`; cache/rate-limit `/stats`; dedupe routes/SQL (routes call `database.js` helpers — resolves M2/A20/P-M12).
12. **P-H8/P-M13/P-M14:** `manualChunks` vendor splitting (three, lil-gui) + explicit `build.target`; move/delete unused images (2.2 MB out of deploys); inject only `version` via define.
13. **P-M4/P-M5:** hoist `getEventHorizonRadius` (cbrt) and `noise` closure out of the particle loop.

**Also in Phase 2:** schedule + execute tested `sqlite3` v6 upgrade (closes `tar` critical chain); **I4 API hosting implementation** (deploy the chosen backend; set prod `VITE_API_URL`); T2/T4 test phases (benchmark core + worker protocol — C5 regression test is the single most important stability test); T5 E2E scaffolding (nightly cadence); S-M7 privacy disclosure UI (consent notice before submission; minimize fingerprint fields).

**Phase 2 exit criteria:** `test:unit` + `test:api` gate CI; lint+typecheck green on whole tree; coverage `src/core/**` ≥ 70%, `server.js` 100% routes; no unused-var/dead-code lint errors; bundle has stable vendor chunk; ~43 MB memory reclaimed; API hosted (or leaderboard explicitly flagged off); migrations in place; `npm audit` clean or residual only in planned-upgrade paths.

### PHASE 3: FEATURE ENHANCEMENT (Week 5–8)

**Goal:** fix the measurement product itself, then add the differentiating features that require a working, trusted, deployable leaderboard.

**Core feature improvements (benchmark integrity — gated by T2 tests):**
1. **C2/A7/A8 — Real stage isolation:** toggle individual passes (`bloomPass.enabled` etc.); return nebula meshes from `createScene`; toggle `.visible` on objects; property-injection tests.
2. **H3/A12 — Max-Q search floor:** nonzero baseline; never re-test known-passed counts; refuse gauntlets at `maxQValue === 0` (mark run invalid).
3. **H4/H5/A13/A27 + M13 — Invalid-run UX:** single terminal `Log.complete`; Submit disabled with explanation for invalid runs; adaptive sample validity so low-end machines get an explained outcome instead of a 400 dead-end.
4. **M6/A24 — Metric honesty:** relabel or correctly instrument "Physics CPU ms" / "GPU Render ms"; fix first-frame FPS (M9); remove or use dead smoothing config.
5. **H7/A16 — BH-mass slider:** one mapping module; presets write slider *position* + refresh label; HTML attributes agree with JS range; extracted pure map/inverse-map functions (T6 tests).
6. **H8/A17/P-M3 — Ghost particles:** track last rendered count, shrink deliberately (or fade); align update cap with render cap.
7. **M28/A36 — Fix "Extreme (Collisions)" copy** (no collisions exist) or implement; **M29** cumulative-vs-per-step "Consumed" semantics; **M27/A35** event-horizon vs disk-radius reconciliation.
8. **1.2 — Stage-registry refactor** of `BenchmarkController` (`{id, setup, measure, evaluate}`) — the single most important architectural change; converts every future stage from a rewrite into an addition.
9. **0.3 — Store per-stage results in DB** (schema migration via Phase 2 migrations) — prerequisite for percentiles + dashboard.

**API enhancements:**
10. **P-M17 — Caching:** `Cache-Control` on `GET /leaderboard`, ETag/`If-None-Match` 304s, `compression()`, invalidate on insert.
11. **0.2/attestation groundwork:** score sanity ranges; nonce/HMAC submission tokens (before any popularity push — S-H1 auth-lite).
12. **Public REST docs** (OpenAPI from existing routes) — trivial once hosted.
13. **T4 completion:** worker handshake/sentinel/reset-timeout/error-path tests green; **T5 E2E:** happy path (fast-mode hook), invalid-run UX, worker-crash resilience, leaderboard XSS regression, API-base regression — nightly + pre-release.

**UI/UX improvements:**
14. **0.4 — Mobile responsiveness pass:** collapsible/bottom-sheet panels, touch-friendly targets, adaptive stage durations (mobile thermal throttling inside 10 s windows), reduced default particle counts (Max-Q already helps). Zero `@media` queries today.
15. **1.1 — Bottleneck-intersection visualization:** CPU-ms vs GPU-ms curves with crossing point per stage — the project's best idea made visible; highest value-per-effort visualization.
16. **1.4 — Post-run results dashboard:** per-stage charts (FPS/min/max/σ) from existing `Log` data (currently text-only).
17. **0.5 — JSON/CSV/PNG export** + schema version; `.log`/JSON import for "send me your run" comparison.
18. **1.6 — Share card** (canvas → PNG + Web Share API) + **deep links** (score encoded in URL hash → "beat my score" challenges, zero backend).
19. **1.7 — PWA offline:** `vite-plugin-pwa` app-shell precache, self-hosted fonts (also fixes S-L3 + dev-COEP font blocking, M32/P-L3), score outbox (IndexedDB → flush on reconnect).
20. **Credibility surface:** show per-run validity/σ ("this run passed 60-sample validity, σ=1.2ms"); publish methodology; consider deterministic-seed reproducible runs.
21. **L4/A25 — Add missing `.log-entry`/`.log-*` CSS**; replace `alert()` with modal/toast (M23/S-L4); fix favicon (L2/A4); `renderLoop` duplicate-init guard (L11); teardown lifecycle on `pagehide` (M21/P-M9).
22. **1.5 — Percentile scoring** ("your GPU test beats 72% of RTX 4060 runs") — needs 0.3 + hosted leaderboard; clones 3DMark's comparison moat.

**Phase 3 exit criteria:** benchmark stages measurably isolated (tests prove it); invalid runs explained, not dead-ended; scores cross-comparable; mobile-usable layout; bottleneck visualization + results dashboard shipped; JSON export + share cards live; E2E suite green nightly; percentile scoring live against hosted API.

### PHASE 4: EXPANSION & SCALE (Week 9–12)

**Goal:** the technical flagship, universal-profiler completeness, and community/growth infrastructure.

**New feature development:**
1. **2.1 — WebGPU GPGPU compute stage** (capability-gated on `capabilities.hasWebGpu`; ~88% availability verified; Firefox excluded ⇒ gating mandatory): GPGPU N-body in compute shaders for 10×+ particle counts; **`timestamp-query` for true GPU-side timing** — fixes the current main-thread-approximated render-ms, making GPU scores genuinely accurate. Additive standalone `src/gpgpu/` module + WGSL; do **not** migrate the WebGL composer to WebGPURenderer (stability lesson).
2. **1.3 — Memory-bandwidth stage** (worker typed-array copy/stride/latency → MB/s; no privileged APIs needed) + **OPFS disk I/O stage** (write/read/append; label in-memory vs file-backed results) — completes the "universal profiler" claim, pure JS in existing worker infra.
3. **2.5 — Profiler "readiness report card" UI:** WebGPU/AI/RT/SIMD readiness from data `profiler.js` already collects but never surfaces — free differentiator.
4. **JS compute microbench stage** (integer/float/GC) — cheap legibility filler ("JS score" vs "Physics score") via the stage registry.
5. **2.3 — i18n scaffold + first 2 locales** (EN + ES/PT-BR/zh-CN by community demand) — directly grows the leaderboard pool (network effect).
6. **2.4 — Accessibility pass:** ARIA on panels/controls, focus-managed submission modal, keyboard shortcuts, `prefers-reduced-motion` results-only mode, screen-reader text summary — compliance + broader score pool.

**Infrastructure scaling:**
7. **P-C1 — Double-buffer physics/render overlap** (two ArrayBuffer pairs; worker steps frame N+1 while main renders frame N) — deployment-safe partial overlap; revisit SAB only if a header-capable host is adopted.
8. **P-H5 — Spatial hashing** (or reduced neighbor sampling) for `complex`/`extreme` at high counts.
9. **P-H1/P-H3/P-H4 — Render budget pass:** remove wasted `antialias` (or composer RT MSAA); real post-pass isolation + lower bloom resolution on weak GPUs; 1–2 nebula layers or low-res-rendered nebulae; **P-M1 billboard/points particles** (~10× triangle reduction: 1.6M tris/frame → ~160k).
10. **API scale:** WAL + cached stats + compression/ETag (Phase 2/3 items) validated under load; rate-limit tuning; consider CDN `s-maxage`.
11. **sqlite3 v6 upgrade completed and tested** (closes the `tar` critical chain permanently).

**Community features:**
12. **Embeddable widget/iframe API** ("Run Nebula" badge on tech sites that submits to the leaderboard) — the cite-flywheel that replicates 3DMark's distribution moat (backend + embed SDK).
13. **Run attestation / verified-result badges** (log-hash + server sanity ranges + rate limiting) — required before 1.5/1.6 popularity push; UserBenchmark cautionary tale.
14. **Hardware-pairing database** ("RTX 4060 + Ryzen 5 runs") — natural extension of percentile scoring.
15. **Network latency/throughput stage** (opt-in; against own leaderboard server — only honest in-browser option; privacy-sensitive).
16. **GitHub release cadence:** cut real GitHub Releases (none exist despite v0.9.21-alpha commit); set `homepageUrl`, topics; normalize LICENSE so GitHub detects GPL-3.0; fix/drop stale badge; reconcile `PROJECT_NEBULA_GUIDE.md` doc drift (SAB claim §4.2).

**Phase 4 exit criteria:** WebGPU stage live + gated + timestamp-queried; memory/disk stages registered; report-card UI shipped; partial physics/render overlap measurable; billboard particles shipped; widget API + attestation live; i18n + a11y passes done; `npm audit` fully clean.

### PHASE 5: ADVANCED INITIATIVES (Month 4+)

**Goal:** long-horizon technical and product expansion, only after Phases 1–4 prove traction.

**Rust/WASM integration (from `RUST_SETUP.md`, per feasibility verdict):**
1. **2.2 — Rust/WASM SIMD physics stage** — **single-threaded only** (threads require SAB → COOP/COEP → impossible on Pages; RUST_SETUP.md's single-threaded decision is correct and must stay):
   - Toolchain: rustup → `wasm-pack` → `wasm32-unknown-unknown`; separate `/rust` directory with generated JS bindings (Vite handles `.wasm` + worker bundling natively).
   - Compile `-C target-feature=+simd128` behind the existing `hasWasmSIMD` capability gate (profiler already detects it via bytecode probe).
   - **Keep the kernel minimal** (fixed-step N-body; no collisions, no consumption logic) — it measures *raw compute*, not simulation fidelity; dual-implementation drift with the JS worker is a real one-person-project cost.
   - CI: rust toolchain step + wasm-pack caching; lazy-load the bundle (~50–200 KB), never in the critical path.
   - "JS vs WASM comparison" metric = stretch-goal marketing, not the deliverable. The deliverable is the SIMD stage itself — the *single-threaded CPU leg* of the CPU-SIMD / GPU-compute / combined triad.
   - **Sequencing rule: WebGPU (Phase 4) before Rust/WASM** — broader reach, zero new toolchain, tests the same "reward modern hardware" thesis.
2. **SAB migration (conditional):** if the app ever moves to a header-capable host (the same migration that unlocks SharedArrayBuffer for the JS worker), revisit multi-threaded WASM and true physics/render overlap (P-C1 option c). Do not attempt on Pages.

**Advanced visualization:**
3. Real GPU-side timing dashboard (combine `timestamp-query` data with per-stage σ/validity displays).
4. Cinematic camera paths / result replays (deferred scope-creep risk — only if community demand).
5. Celestial events / sound design (guide wishlist — polish, not strategy).
6. OG-image generation for link previews (canvas-based, no dep, or `satori`).

**Enterprise / platform features (defer until real traffic):**
7. Accounts/profiles (auth maintenance burden — defer until leaderboard has traffic).
8. AI/ML inference stage (WebXPRT precedent says the category exists; heavy deps ONNX Runtime Web/Transformers.js — option value only; revisit only if P2/P4 flagships prove engagement).
9. Embeddable-widget analytics + third-party result-verification API (OpenAPI + JSON schema, semver'd results schema from Phase 3).
10. Alternative physics workloads (fluid/cloth) — **reject unless rebranded** as "Nebula gauntlet plugins" via the stage registry and community-demanded.

**Phase 5 exit criteria (each independent):** Rust SIMD stage shipped + gated + benchmarked against JS; visualization/dashboard suite complete; enterprise features shipped only against measured demand.

---

## IMPLEMENTATION CHECKLIST

### Phase 1 — Critical Fixes (Week 1–2)
- [ ] 1.1 Escape/`textContent` leaderboard rendering + server-side name validation *(C1/S-C1/A6)*
- [ ] 1.2 CSP meta (Pages build) + `helmet()` + security headers *(S-H4)*
- [ ] 1.3 `VITE_API_URL` configurable API base in both client files + unreachable-API UI gate *(C3/S-H2/A9)*
- [ ] 1.4 CORS allow-list + `express-rate-limit` *(S-H1/H1)*
- [ ] 1.5 Lower-clamp `limit` on all read endpoints + unit-test-ready *(S-C2/H2/A21)*
- [ ] 1.6 `npm audit fix` (non-breaking set) *(S-H5 partial)*
- [ ] 1.7 `express.json({limit:'10kb'})` + NaN→400 params + score bounds + `system.*` type checks *(S-M1/S-H3 partial)*
- [ ] 1.8 Worker try/catch → `worker_error` post + `physicsWorker.onerror` + in-page error surface *(C4/A10/P-M6)*
- [ ] 1.9 Per-request resolver protocol with timeout for particle resets; mutual exclusion vs benchmark changes *(C5/A11)*
- [ ] 1.10 Delete/archive `nebula-ausp-fresh/`; fix `package.json` name *(H9/A5)*
- [ ] 1.11 Delete duplicate `/leaderboard` route + fix route comments *(M1/A1)*
- [ ] 1.12 Fix CI retry-loop (`exit 1`) or replace with `npm ci`; switch CI to `npm ci` *(S-M5/S-M2)*
- [ ] 1.13 Enable Dependabot alerts + `.github/dependabot.yml` *(S-M3)*
- [ ] 1.14 Restrict `workflow_dispatch` to default branch; `timeout-minutes: 15` *(S-M6)*
- [ ] 1.15 `git rm --cached dist/ public/leaderboard-data.json`; broaden `.gitignore` *(M31/A31/S-L1/S-M8)*
- [ ] 1.16 **DECISION:** API hosting target vs leaderboard flag-off *(H10/S-H6/I4 — gates Phase 2)*
- [ ] 1.17 Mark `RUST_SETUP.md` aspirational / remove phantom "Phase 3" profiler comments *(M34/A26)*
- **Dependencies:** 1.16 (decision) precedes Phase 2 hosting implementation and Phase 3 API work. 1.10 precedes all Phase 2 test investment. 1.1–1.5 are independent of each other.
- **Success criteria:** live-site XSS chain closed (no unescaped sink + CSP blocks inline handlers); production client never hits `localhost:3000` unconfigured; worker crash → visible error; reset has timeout; CI cannot report false install success; `nebula-ausp-fresh/` untracked; audit-clean `git status`.

### Phase 2 — Foundation Hardening (Week 3–4)
- [ ] 2.1 T0: `createApp(db)` factory + listen guard *(server testability)*
- [ ] 2.2 T0: extract `calculateTrimmedMean` + max-Q search pure functions *(benchmark testability)*
- [ ] 2.3 T0: extract physics pure functions → `physics_core.js` *(worker testability)*
- [ ] 2.4 T0: `src/core/constants.js` (STRIDE/sentinels/thresholds/flags) *(M35/S-L5)*
- [ ] 2.5 T0: Vitest + coverage + jsdom + Supertest + Playwright installed; scripts + config
- [ ] 2.6 T1: core unit tests (`log.js`, `database.js`, `profiler.js`) — ~35–40 tests incl. H2/A21 + M10/A22 living-spec mocks; **first CI gate**
- [ ] 2.7 I1: ESLint flat config + Prettier + one-tree format commit; `lint` scripts
- [ ] 2.8 I1: `jsconfig.json` `checkJs`/`strict` on `src/core/**` + `server.js`; `typecheck` CI gate
- [ ] 2.9 I1: husky + lint-staged + commitlint + `prepare` script
- [ ] 2.10 CI: `ci` job (lint→typecheck→unit→api→build); `deploy` needs ci; branch protection; SHA-pin actions; Node 22 + `engines` + `.nvmrc`
- [ ] 2.11 I2: env wiring (`VITE_API_URL`/`PORT`/`DB_PATH`/`.env.example`/config module); server logging + graceful shutdown
- [ ] 2.12 I2: database migrations + `db:migrate`/`db:reset`/`db:seed`; fresh-clone bootstrap docs
- [ ] 2.13 I2: single coherent release path (fix or remove `deploy` script) *(H10)*
- [ ] 2.14 I4: implement API hosting decision from 1.16; prod `VITE_API_URL`
- [ ] 2.15 Perf Tier 1: clamp dpr ≤2 *(P-H2)*; MAX_PARTICLES→ceiling + delete dead arrays *(P-C2/P-H6/P-M7)*; DOM throttling *(P-H9/P-H10/P-M15)*; delete starRenderer + twinkle timer *(P-M2/P-L2)*
- [ ] 2.16 Perf DB: COUNT(*) rank *(P-H7/P-L4)*; WAL *(P-M10)*; cached/rate-limited stats *(P-M11)*; dedupe routes/SQL→helpers *(M2/A20/P-M12)*
- [ ] 2.17 Perf build: `manualChunks` + `build.target` *(P-H8)*; remove unused images from deploy *(P-M13)*; version-only define *(P-M14/S-L2)*; hoist cbrt/noise closure *(P-M4/P-M5)*
- [ ] 2.18 T3: Supertest API suite — ~20 tests; deploy blocked on it
- [ ] 2.19 Tested `sqlite3` v6 upgrade *(closes tar chain)*
- [ ] 2.20 S-M7: privacy consent/disclosure UI before submission; minimize fingerprint fields
- **Dependencies:** 2.1–2.5 before 2.6/2.18/2.19-tests. 2.10 before branch protection value. 2.12 before any C1/H5 schema migration. 2.14 after 1.16. Perf items (2.15–2.17) independent of tests but should land behind the 2.6 gate.
- **Success criteria:** unit+API suites green and gating; lint+typecheck clean; `src/core/**` ≥70% coverage, `server.js` 100% routes; ~43 MB memory reclaimed; stable vendor chunk; API reachable in production (or leaderboard explicitly off); `npm audit` clean except planned sqlite3 path (then clean too); migrations operative.

### Phase 3 — Feature Enhancement (Week 5–8)
- [ ] 3.1 T2: benchmark-core tests — state machine, search floor, scoring, invalid-run paths, async catches, post-fix stage isolation (~20 tests, fake timers)
- [ ] 3.2 C2: real stage isolation (per-pass toggles; return nebula meshes from `createScene`)
- [ ] 3.3 H3: max-Q search floor (nonzero baseline; no re-test; refuse 0-particle gauntlets)
- [ ] 3.4 H4/H5/M13/A27: invalid-run UX (single `complete`; disabled Submit + explanation; adaptive validity)
- [ ] 3.5 M6/M9/A24: metric honesty (relabel/instrument physics-CPU + render-time; first-frame FPS; smoothing)
- [ ] 3.6 H7/A16: BH-mass slider single mapping module + preset inverse-map + label refresh + HTML attrs
- [ ] 3.7 H8/A17: ghost-particle count shrink + update-cap alignment
- [ ] 3.8 M27/M28/M29/A35/A36: physics-copy/semantics reconciliation (horizon vs disk; "Collisions" copy; consumed cumulative)
- [ ] 3.9 Stage-registry refactor of `BenchmarkController` *(1.2 — key leverage point)*
- [ ] 3.10 Per-stage results in DB (migration) *(0.3)*
- [ ] 3.11 API caching: Cache-Control + ETag/304 + compression *(P-M17)*
- [ ] 3.12 Submission attestation groundwork (sanity ranges; nonce/HMAC) *(0.2)*
- [ ] 3.13 T4: worker protocol tests (reset timeout/race — **most important stability test**; error path; handshake/sentinels; physics-core math)
- [ ] 3.14 T5: E2E Playwright suite (happy path w/ fast-mode hook; invalid-run UX; worker-crash; XSS regression; API-base regression) — nightly + pre-release
- [ ] 3.15 Mobile CSS pass (collapsible panels; touch targets; adaptive stage durations) *(0.4)*
- [ ] 3.16 Bottleneck-intersection visualization *(1.1)*
- [ ] 3.17 Post-run results dashboard from Log data *(1.4)*
- [ ] 3.18 JSON/CSV/PNG export + schema version + import *(0.5/5.9)*
- [ ] 3.19 Share card (PNG + Web Share API) + deep links *(1.6)*
- [ ] 3.20 PWA offline + self-hosted fonts + score outbox *(1.7; also fixes S-L3/M32/P-L3)*
- [ ] 3.21 Credibility surface: per-run validity/σ display; methodology page
- [ ] 3.22 Percentile scoring *(1.5 — needs 3.10 + 2.14)*
- [ ] 3.23 UI hygiene: `.log-*` CSS *(L4/A25)*; modal/toast replaces `alert()` *(M23)*; favicon *(L2/A4)*; renderLoop guard *(L11)*; teardown lifecycle *(M21/P-M9)*; T6 UI tests
- [ ] 3.24 OpenAPI docs from routes
- **Dependencies:** 3.1 before 3.2–3.5 (tests first); 3.2 needs `createScene` contract change; 3.9 before any new stage types; 3.10 before 3.22; 3.13/3.14 after 3.2–3.8 land (they assert the fixes); 3.22 needs 3.10 + hosted API (2.14).
- **Success criteria:** stage isolation proven by tests; invalid runs explained; scores cross-comparable; mobile-usable; visualization + dashboard + exports + share live; E2E green nightly; percentiles live; `src/core/**` coverage holds ≥70% with new code tested.

### Phase 4 — Expansion & Scale (Week 9–12)
- [ ] 4.1 WebGPU GPGPU compute stage + `timestamp-query` GPU timing (capability-gated; additive module) *(2.1)*
- [ ] 4.2 Memory-bandwidth stage + OPFS disk stage *(1.3)*
- [ ] 4.3 Profiler readiness report-card UI *(2.5)*
- [ ] 4.4 JS compute microbench stage via registry
- [ ] 4.5 i18n scaffold + 2 locales *(2.3)*
- [ ] 4.6 Accessibility pass: ARIA, focus traps, reduced-motion results mode, SR text summary *(2.4)*
- [ ] 4.7 Double-buffer physics/render overlap *(P-C1)*
- [ ] 4.8 Spatial hashing / neighbor-sampling reduction *(P-H5)*
- [ ] 4.9 Render budget: antialias fix *(P-H1)*; post-pass isolation + bloom scaling *(P-H3)*; nebula layer reduction *(P-H4)*; billboard/points particles *(P-M1)*
- [ ] 4.10 Embeddable widget/iframe API + cite-flywheel groundwork
- [ ] 4.11 Run attestation / verified badges (before popularity push)
- [ ] 4.12 Hardware-pairing database
- [ ] 4.13 Opt-in network latency/throughput stage
- [ ] 4.14 Repo metadata: real GitHub Releases; `homepageUrl`; topics; LICENSE normalization; badge fix; guide doc-drift reconciliation
- [ ] 4.15 API load validation (WAL/cache/rate-limits under load)
- **Dependencies:** 4.1 needs 3.9 (registry) + 3.14 (E2E harness); 4.2/4.4 need registry; 4.11 before any 3.19/3.22 popularity push; 4.14 independent.
- **Success criteria:** WebGPU stage live+gated with true GPU timing; memory/disk stages registered; report card shipped; overlap measurable; triangle count ~10× reduced; widget + attestation live; i18n+a11y shipped; `npm audit` fully clean.

### Phase 5 — Advanced Initiatives (Month 4+)
- [ ] 5.1 Rust toolchain: rustup + wasm-pack + `wasm32-unknown-unknown`; `/rust` dir; CI rust step + caching
- [ ] 5.2 Minimal single-threaded N-body kernel (fixed-step; no collisions/consumption); `-C target-feature=+simd128` behind `hasWasmSIMD` gate
- [ ] 5.3 Lazy-loaded WASM bundle (~50–200 KB, never critical path); SIMD stage in registry
- [ ] 5.4 JS-vs-WASM comparison metric (stretch goal only)
- [ ] 5.5 Advanced visualization: GPU-timing dashboard; OG-image generation; (defer: cinematic replays, celestial events, sound)
- [ ] 5.6 Conditional: SAB/multi-thread WASM migration **only** if moving to a header-capable host
- [ ] 5.7 Enterprise (demand-gated): accounts/profiles; AI-inference stage; third-party verification API; gauntlet plugins
- **Dependencies:** 5.2–5.3 after 4.1 (WebGPU first — sequencing rule); 5.6 after any hosting migration decision; 5.7 only against measured traffic.
- **Success criteria:** SIMD stage shipped, gated, benchmarked; CPU-SIMD/GPU-compute/combined triad complete; enterprise items shipped only with evidence of demand.

### Cross-phase invariants (from all reports)
1. **Stability-first rule:** new stages are capability-gated and additive; never alter the existing gauntlet's measurement path (scoring comparability would break).
2. **Preserve the positives:** parameterized SQL, transferable buffers, minimized workflow permissions, untracked DB, ring-buffer graphs, LOD/culling, debounced sliders, statistical validity gates.
3. **One-person-project discipline:** prefer stdlib/native APIs over deps; every phase item must be low-maintenance; the stage registry is the leverage point that keeps work additive.
4. **Anti-abuse before popularity:** rate limiting + attestation (1.4, 3.12, 4.11) must land before share/percentile features are promoted.
5. **Never test the fork:** `nebula-ausp-fresh/` stays deleted (1.10).

---

*End of comprehensive report. Source reports: `code_quality_report.md`, `anomalies.md`, `security_audit.md`, `performance_audit.md`, `feature_expansion_plan.md`, `testing_infrastructure_report.md`, `github_health_report.md` (all in `work/audit/`, all dated 2026-12-06). No application source files were modified by this compilation.*
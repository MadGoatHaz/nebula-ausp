# Nebula AUSP — Feature Expansion Plan
**Author:** Product Strategy & Feature Architect (general)
**Date:** 2026-12-06
**Scope:** Current feature audit, competitive landscape, gap analysis, prioritized expansion roadmap, Phase 3 Rust/WASM feasibility.
**Evidence base:** Full source read (`src/main.js`, `src/core/*`, `src/physics/physics.worker.js`, `src/components/*`, `server.js`, `vite.config.js`, `index.html`, `leaderboard.html`, `package.json`, `README.md`, `PROJECT_NEBULA_GUIDE.md`, `RUST_SETUP.md`). Web verification: browserbench.org, 3dmark.com, caniuse.com/webgpu (fetched 2026-12-06).

---

## 1. Executive Summary

Nebula AUSP is a **zero-install, visually spectacular, adaptive browser benchmark** that scores CPU, GPU, and combined system performance using an N-body black-hole physics workload. It is feature-complete for Phase 1, with a working-but-local Phase 2 leaderboard and a well-scoped Phase 3 plan (Rust/WASM, WebGPU).

**Core value proposition (verified against code):** adaptive calibration (Max-Q search) + bottleneck attribution (CPU ms vs GPU ms intersection) + comparable public scoring — a combination no fetched competitor offers in-browser.

** Biggest single blocker:** the leaderboard API base URL is hardcoded to `http://localhost:3000` (`src/main.js:671`, `src/leaderboard.js:5`), so the "community platform" vision cannot ship to the GitHub Pages deploy. Everything else is expansion; this is a prerequisite.

** Top expansion bets, in order:**
1. Deploy a real backend + configurable API base (unlocks Phase 2).
2. WebGPU GPGPU compute stage (flagship; ~88% global browser availability verified).
3. Bottleneck-intersection visualization (unique explanatory value, already on roadmap).
4. Memory-bandwidth + OPFS disk stages (cheap, rounds out the "profiler" claim).
5. Mobile responsiveness pass (currently zero `@media` queries in 406 lines of CSS).

---

## 2. Current State Map (What the Project Does Today)

### 2.1 Benchmark system (`src/core/benchmark.js`, 511 lines)
- **4-stage state machine:** Max-Q Search (3s/stage) → GPU Stress (10s) → CPU Stress (10s) → Combined (10s). Total run ≈ 45s + warmups.
- **Adaptive Max-Q search:** finds max particle count sustaining ≥58 FPS; 3-tier increments (20k → 8k → 2k), hard cap `HARD_MAX_Q = 120,000`.
- **Statistical rigor:** 15% trimmed mean, 1.5s warm-up windows, min 60 samples/stage validity check, explicit INVALID marking (no silent Infinity/NaN — Case File #G remediation).
- **Stage isolation technique:** GPU stage = simple physics + full visuals; CPU stage = extreme physics + visuals disabled; Combined = complex physics + full visuals. Per-stage BH mass constants (400k/600k/2M/1M).
- **Scoring v1:** `score = (1/gpuMs)*50000 + (1/cpuMs)*50000 + fps*10`. Single composite number; no percentile context, no normalization by resolution/pixel ratio.
- **Particle-count ramping:** linear steps of 20k during warm-up with worker sync confirmation per step.

### 2.2 Physics engine (`src/physics/physics.worker.js`, 615 lines)
- Runs in a **Web Worker**; buffer ping-pong via `postMessage` transferables (**not** SharedArrayBuffer — consistent with GitHub Pages COOP/COEP limitation, Case File #E; note: guide §4.2 claims SAB, code does not use it — doc drift).
- **Three quality modes:** `simple` (BH-only orbital integration), `complex` (neighbor-field N-body influence), `extreme` (stronger influence + turbulence).
- **Accretion mechanics:** event-horizon consumption (`markConsumed`, x>99998 sentinel), particle respawn, mass-scaled horizon radius (`R_EVENT_HORIZON_BASE * cbrt(mass/baseline)`), velocity/dt clamps (`MAX_SPEED=1200`, `MAX_DT=1/30`).
- Seeded with 3-band radial distribution (inner disk / main body / halo) + vertical structure to avoid flat-disc artifact.

### 2.3 Visualization (`src/components/scene.js`, 320 lines + shaders in main.js)
- Three.js r0.164 scene: black hole (event horizon sphere + photon ring), **procedural accretion disk** (simplex-noise GLSL, rotating UV warp), **polar jets** (8,000 capped particles, lifetime/respawn), **3-layer volumetric nebula shells** (BackSide additive noise shaders), starfield (2,000 pts on separate renderer layer), orbiting moon.
- **Post-processing chain:** RenderPass → UnrealBloom → Film grain → Vignette (stable by design per guide §4.1).
- **Particle rendering:** InstancedMesh with custom ShaderMaterial (velocity-stretch motion blur, speed-based HSL coloring), LOD thinning (÷2 / ÷5 by distance), frustum culling, `RENDER_MAX_PARTICLES = 80,000` draw cap, per-frame update cap 50k.
- OrbitControls camera; lil-gui hidden panel for bloom/film/vignette tuning.

### 2.4 System profiler (`src/core/profiler.js`, 265 lines)
- Detects: CPU cores, deviceMemory, JS heap stats, high-entropy UA (platform/arch/model), WebGPU adapter info + **feature and limits enumeration** (incl. `timestamp-query`, `shader-f16`, ray-tracing feature probes), WebGL debug renderer/vendor + extension list + WebGL2 params, **WASM/SIMD/Threads capability probes** (bytecode module tests), screen, connection API, timezone/language.
- This is already a **capability detector ahead of most browsers' own tools** — the raw material for an "AI-readiness"/"future-tech-readiness" report card exists but is only surfaced as a summary line.

### 2.5 Leaderboard (`server.js` + `src/core/database.js` + `src/leaderboard.js`)
- Express 5 + SQLite (better-sqlite promise wrapper). Scores table with system metadata (gpu, cpuCores, os, browser, memory, resolution, architecture).
- Endpoints: `GET /leaderboard` (top-N, capped 100), `POST /leaderboard` (validated), `GET /leaderboard/stats`, `GET /leaderboard/gpu/:gpu`, `GET /leaderboard/cpu/:cores`, `GET /leaderboard/score/:id`. Rank via `ROW_NUMBER()`.
- Frontend: submission modal (name + system summary), Top-3 panel on main page, `leaderboard.html` table.
- **Defects found:** duplicate `GET /leaderboard` route registered twice (`server.js:28` and `server.js:89` — second is dead code); no rate limiting, no nonce/attestation, no pagination, no score-range sanity caps beyond `> 0`.

### 2.6 Diagnostics & logging (`src/core/log.js`, `src/main.js` live panel)
- Live metrics: FPS, particles, consumed, physics ms, render ms, JS heap MB; two canvas ring-buffer graphs (240 samples, EMA-smoothed min/max, legend + current-value markers).
- Downloadable `.log`: full system info, per-stage min/max/stdDev stats, session ID, event stream. **Text-only export; no JSON/CSV.**

### 2.7 Sandbox mode
- Particle slider (0–150k, debounced, queued resets with worker sync), BH mass slider (exponential UI mapping 2e5–5e7), physics quality selector, **4 scenario presets** (Quiet Solitude / Active Accretion / Complex Dance / Extreme Collision), camera reset.

### 2.8 Platform facts
- Vite 7 multi-page build (`index.html` + `leaderboard.html`), deployed to GitHub Pages via `gh-pages` + Actions.
- **No tests, no linting, no CI beyond deploy.** No PWA/service worker. Google Fonts loaded from external CDN (offline-hostile).
- `package.json` name is `nebula-ausp-fresh` (stale); a duplicate `nebula-ausp-fresh/` directory exists in the repo (code-copy drift risk).
- CSS: 406 lines, **zero `@media` queries** — desktop-only layout.

---

## 3. Core Value Proposition

**One sentence:** *Nebula AUSP tells you, in one number and one beautiful picture, whether your CPU, your GPU, or both are the bottleneck — without installing anything.*

Decomposed into its pillars (each verified in code):
1. **Zero-install accessibility** — runs on any WebGL2 browser; the barrier to entry is a URL.
2. **Adaptive fairness** — Max-Q search normalizes workload to each system's ceiling, so a laptop and a rig get comparable tests (this is the project's smartest design decision; native benchmarks cannot do this in a shared link).
3. **Bottleneck attribution** — physics-ms vs render-ms is the only in-browser diagnostic that explains *why* a score is what it is.
4. **Spectacle as distribution** — the black-hole scene is shareable content; benchmarks that look good get shared (3DMark's moat is likewise visual credibility).

**Credibility risk to the value prop:** browser benchmarks are widely distrusted vs native tools (noise from browser scheduling, thermal states, power plans, background tabs). The project's statistical machinery (trimmed mean, warmup, validity gates) is genuinely good — but it is **invisible to users**. Surfacing it ("this run passed 60-sample validity, σ=1.2ms") is a credibility feature, not just an engineering one.

---

## 4. Competitive Landscape

### 4.1 Verified via fetch (2026-12-06)

| Project | Type | What it does | Nebula's gap vs it | Nebula's advantage vs it |
|---|---|---|---|---|
| **BrowserBench.org** (Speedometer 3.1, JetStream 3.0, MotionMark 1.3.2) | Browser suite, open governance, browser-vendor maintained | JS responsiveness, JS+WASM app simulation, graphics/motion | No hardware profiling, no GPU compute score, no adaptive calibration, no leaderboard comparison | Nebula scores hardware (CPU/GPU), not just browser engines; adds physics workload + public comparison |
| **3DMark / UL Solutions** (3dmark.com) | Native cross-platform (Win/macOS/Android/iOS) | 30+ tests: ray tracing, rasterization, CPU, SSD gaming; 100M+ result DB; vendor-sponsored; GPU/CPU comparison tools; Hall of Fame | Not browser-based; install required; no zero-click experience | Nebula is install-free and instantly shareable; 3DMark validates the *scoring + comparison + Hall of Fame* playbook Nebula should clone |
| **WebGPU availability** (caniuse.com, Nov 2026 data) | — | Chrome/Edge 113+, Opera 99+, Samsung Internet 24+, **Safari 26+**, Firefox **not supported** (145–164 disabled); ~88% global usage | Firefox users excluded → capability gating is mandatory (project already plans this) | WebGPU is now mainstream enough to be the Phase 3 flagship rather than a niche experiment |

### 4.2 Known but not re-verified this pass (knowledge-base; treat as directional)

| Project | Relevance |
|---|---|
| **benchmarks.game** | Real-time online benchmarking *game* comparing live systems — closest philosophical analog (fetch failed this pass; verify before citing). |
| **Unigine Superposition/Heaven** | Native GPU benchmarks; visual-spectacle-first positioning like Nebula. |
| **WebXPRT** (Principled Technologies) | Cross-platform suite incl. browser tests + AI photo-enhancement test — proof that "AI workload in browser benchmark" is an accepted category. |
| **Geekbench 6 / BrowserBench-adjacent** | Native CPU reference; community comparison culture. |
| **PugetBench** | Native content-creation benchmarks; dominates "real workload" credibility. |
| **UserBenchmark** | Community leaderboard model with known reputation issues — cautionary tale for Nebula's anti-abuse design. |
| **Octane/Kraken/Sunspider/Basemark Web** | Legacy JS benchmarks; mostly dead — confirms browser-benchmark space is under-served, not crowded. |

### 4.3 Landscape conclusion

The browser-benchmark niche has **two poles**: (a) browser-engine benchmarks (BrowserBench — measures the *browser*, not the *machine*), and (b) native hardware benchmarks (3DMark/Cinebench — measures the *machine*, but requires install). **Nebula AUSP is the only fetched-verified project attempting machine-level profiling with zero install and a visual workload.** The competitive strategy is not to out-score 3DMark; it is to own the "one link, one score, one picture" category and borrow 3DMark's comparison/Hall-of-Fame mechanics.

---

## 5. Feature Gap Analysis

Assessed against the nine requested categories. Effort: S (<1 day), M (1–5 days), L (>1 week).

### 5.1 Additional benchmark types
| Gap | Current state | Opportunity | Feasibility (current stack) | Effort |
|---|---|---|---|---|
| **Memory bandwidth** | Only `performance.memory` heap *size* (Chromium-only, privacy-quantized) | Worker-based typed-array copy/stride/latency microbench → MB/s score. Raw bandwidth measurement does **not** need privileged memory APIs. | Pure JS in existing worker infra; no new deps. | S–M |
| **Disk/Storage I/O** | None | **OPFS** (Origin Private File System) write/read/append benchmarks — no permissions prompt, available in all modern browsers. Gives the "full system profiler" claim a storage leg. | Pure JS; caveat: in-memory vs file-backed OPFS differ; label results accordingly. | M |
| **Network** | `navigator.connection` info only (informational) | Latency/throughput test against *own* leaderboard server (fetch generated payloads). Only honest option in-browser; privacy-sensitive → opt-in. | Needs deployed backend first (P0 dependency). | M |
| **JS compute microbench** | Implicit in physics | Integer/float/GC micro-stages; cheap filler that makes scores more legible ("JS score" vs "Physics score"). | Pure JS. | S |
| **GPU compute (WebGPU)** | Detection only (profiler enumerates features/limits; nothing uses them) | **Phase 3 flagship:** GPGPU N-body in compute shaders; 10×+ particle counts; `timestamp-query` for true GPU-side timing (current render-ms is main-thread-approximated). | New module, capability-gated; Three.js WebGPURenderer exists but a standalone WebGPU module is cleaner than migrating the WebGL composer. | L |
| **AI/ML inference** | None | Small WebGPU matmul/transformer-inference stage. Trendy, differentiating (WebXPRT precedent), but heavy deps (ONNX Runtime Web / Transformers.js) and maintenance burden for a one-person project. **Defer; option value only.** | New heavy deps. | L+ |

### 5.2 More visualization modes
- **Bottleneck-intersection overlay** (already in README "Future Plans"): plot CPU-ms and GPU-ms curves with the crossing point highlighted per stage. **Highest value-per-effort visualization** — it converts the project's best idea into its best screenshot. M.
- **Post-run results dashboard:** reuse the existing ring-buffer history to render per-stage charts (FPS/min/max/σ) after completion; currently data exists in `Log` but is only text-exported. M.
- **Cinematic camera paths / result replays:** nice-to-have; scope-creep risk. Defer.
- **Alternative workloads (fluid, cloth, fractals):** dilutes the black-hole brand identity. **Reject** unless rebranded as "Nebula gauntlet plugins" with a stage registry (see 5.4).

### 5.3 Social / sharing
- **Share card:** render score + system summary + mini-chart to a canvas → PNG download + Web Share API; OG-image generation for link previews. The current `.log` file is not shareable content. M.
- **Deep links:** encode score/run summary in URL hash → "beat my score" challenges; zero backend needed. S.
- **Verified-result badges / run attestation:** log-hash + server-side sanity ranges + rate limiting; the guide already lists abuse protection as a Phase 2 priority. M (backend-dependent).
- **Accounts/profiles:** defer until leaderboard has real traffic; adds auth maintenance burden.

### 5.4 API extensibility
- **Pluggable stage registry:** `BenchmarkController` is already a state machine with per-stage setup/teardown; refactor stages into a registry (`{id, setup, measure, evaluate}`) so memory/disk/WebGPU stages slot in without touching the controller. **This is the single most important architectural change** — it converts every future benchmark type from a rewrite into an addition. M.
- **Versioned results schema:** JSON schema for run results (semver'd); enables import/export, third-party analysis, and future score migration. S.
- **Embeddable widget/iframe API:** let tech sites embed a "Run Nebula" badge/widget that submits to the leaderboard — the distribution play that replicates 3DMark's "500+ tech publications" cite-flywheel. L (backend + embed SDK).
- **Public REST docs:** trivial once backend is deployed; OpenAPI spec from existing routes. S.

### 5.5 Mobile responsiveness
- **Current state: none.** Zero `@media` queries; fixed desktop panels will overlap a phone viewport; OrbitControls supports touch but UI does not adapt.
- Needed: collapsible/bottom-sheet panels, touch-friendly slider targets, adaptive stage durations (mobile SoCs thermally throttle inside 10s windows → scores drift; consider 5s stages or longer warmups on mobile UA), reduced default particle counts (Max-Q search already handles this adaptively — a hidden strength for mobile).
- **Strategic note:** 3DMark's growth is mobile-led; a "benchmark your phone from a link" use case is Nebula's most viral-possible audience. M.

### 5.6 Accessibility
- Current: no ARIA roles/labels, no keyboard navigation beyond browser defaults, modal lacks focus trap, no `prefers-reduced-motion` handling, dark-UI contrast unaudited, results are visual-only.
- Plan: ARIA on panels/controls, focus-managed submission modal, keyboard shortcuts for benchmark start/cancel, **results-only mode** for reduced-motion users (benchmark requires animation, but the *report* shouldn't), text results summary readable by screen readers. M. Note: accessibility here also broadens the leaderboard pool (more scores = better comparisons).

### 5.7 Internationalization
- All strings hardcoded English across `ui.js`, `main.js`, modals, leaderboard.
- Plan: extract strings to locale JSON; tiny custom `t()` helper or `i18next` (+`i18next-http-backend` for lazy locales). Launch with EN + 2 locales chosen by contributor/community demand (ES, PT-BR, zh-CN candidates). **i18n directly grows the leaderboard pool** — a compounding network-effect feature. S scaffold / M full.

### 5.8 Offline capabilities
- Current: Google Fonts from external CDN (breaks offline + privacy); no service worker; no PWA manifest.
- Plan: `vite-plugin-pwa` (app-shell precache, self-hosted font), **score outbox** (IndexedDB queue → flush on reconnect), PWA install prompt. Kiosk/demo-event friendly; cheap credibility win. S–M.

### 5.9 Export / import
- Current: single human-readable `.log` text download.
- Plan: **JSON export** (structured run: system caps + per-stage stats + score + schema version), **CSV export** (spreadsheet users), **PNG chart export** (per-stage graphs), **`.log`/JSON import** for sharing/verification ("send me your run, I'll compare"). All S individually; together M.

---

## 6. "Next Level" Assessment

### 6.1 What would make Nebula stand out (differentiators, ranked)
1. **WebGPU GPGPU stage** — no fetched competitor scores GPU *compute* in-browser at scale. With `timestamp-query` it also fixes the current main-thread render-time approximation, making GPU scores genuinely accurate. This is the technical flagship.
2. **Bottleneck attribution UI** — unique explanatory value; turns a number into an insight. No competitor does this in-browser.
3. **Adaptive fairness + public comparison** — clone 3DMark's Hall-of-Fame/percentile mechanics ("your GPU test beats 72% of RTX 4060 runs") on top of Max-Q's fairness story. Percentiles require the deployed leaderboard + stored per-stage data (schema change: store stage results, not just composite).
4. **Credibility surface** — publish methodology, show validity/σ per run, offer deterministic-seed reproducible runs. Cheap, and no browser benchmark currently markets rigor.
5. **Embeddability** — the cite-flywheel (widget on review sites) is how any benchmark becomes a standard.

### 6.2 Technically feasible with current stack (no new architecture)
- All of: memory/disk/OPFS stages (as worker messages), results dashboard + JSON/CSV/PNG export, share cards, deep links, i18n scaffold, PWA/offline, accessibility pass, mobile CSS, stage-registry refactor, profiler "readiness report card" (data already collected, just not surfaced).
- Rationale: the codebase is modular (worker ↔ controller ↔ scene separation is clean), the state machine is stage-oriented, and the profiler already gathers everything a report card needs.

### 6.3 Requires new dependencies or architecture changes
| Change | Why needed | New deps / arch impact |
|---|---|---|
| **Deployed backend + configurable API base** | Hardcoded `localhost:3000` blocks all sharing; GH Pages is static-only | Cloudflare Workers + D1/KV (guide's own suggestion) or keep Express on Fly/Railway; frontend: `import.meta.env` API base + fallback. **Prerequisite for everything social.** |
| **Stage registry refactor** | Pluggable benchmark stages | Refactor of `benchmark.js` only; no new deps |
| **WebGPU compute module** | Phase 3 flagship | New `src/gpgpu/` module + WGSL; no dep (native API); gate on `capabilities.hasWebGpu` |
| **Rust/WASM pipeline** | Phase 3 SIMD physics | `wasm-pack` + CI rust toolchain step; `/rust` dir per RUST_SETUP.md |
| **Rate limiting / attestation** | Anti-abuse before public launch | `express-rate-limit`; nonce/HMAC on submissions |
| **OG-image / share-card generation** | Social sharing | Canvas-based (no dep) or `satori` (dep) |
| **PWA** | Offline + install | `vite-plugin-pwa` |
| **i18n** | Localization | Custom `t()` (no dep) or `i18next` |

### 6.4 Phase 3 Rust/WASM feasibility (RUST_SETUP.md assessment)

**Verdict: FEASIBLE and well-scoped as written, with three caveats.**

1. **Toolchain path is correct:** rustup → `wasm-pack` → `wasm32-unknown-unknown` is the standard route; the plan for a separate `/rust` directory with generated JS bindings integrates cleanly with Vite (Vite handles `.wasm` + worker bundling natively).
2. **SIMD is safe to target:** `simd128` is baseline in all browsers that matter (Chrome 91+, Firefox 89+, Safari 16.4+), and `profiler.js` **already detects `hasWasmSIMD`** via bytecode probe — the capability gate the guide demands exists. Compile with `-C target-feature=+simd128` behind that gate.
3. **Threads are NOT viable on GitHub Pages:** WASM threads require SharedArrayBuffer → COOP/COEP headers → impossible on Pages (Case File #E). RUST_SETUP.md's "single-threaded" decision is therefore **correct and must stay**; multi-threaded WASM is only possible if the app moves to a header-capable host (same migration that unlocks SAB for the JS worker).
4. **Caveats:**
   - **Dual-implementation drift:** keeping JS worker physics + Rust physics in sync is a real maintenance cost for a one-person project. Keep the Rust kernel minimal (fixed-step N-body, no collisions, no consumption logic) — it measures *raw compute*, not simulation fidelity.
   - **CI cost:** GitHub Actions needs a rust toolchain step + wasm-pack caching; bundle adds ~50–200KB (lazy-load it, never in the critical path).
   - **"JS vs WASM comparison" metric** (RUST_SETUP.md §4) is good marketing but should be a stretch goal, not the deliverable — the deliverable is the SIMD stage itself.
5. **Suggested sequencing:** WebGPU compute stage *before* Rust/WASM. WebGPU has broader reach (~88% verified), zero new toolchain, and tests the same "reward modern hardware" thesis. Rust/WASM then becomes the *single-threaded CPU* leg of the triad (CPU SIMD / GPU compute / combined).

---

## 7. Prioritized Roadmap

### P0 — Unlock the vision (prerequisites, ~1–2 weeks total)
| # | Item | Effort | Rationale |
|---|---|---|---|
| 0.1 | Configurable API base URL + deployed backend (Workers/D1 or Express-on-Fly) | M | Hard blocker for Phase 2; everything social depends on it |
| 0.2 | Fix duplicate `GET /leaderboard` route; add rate limiting + score sanity ranges | S | Dead code + abuse surface before public launch |
| 0.3 | Store per-stage results in DB (not just composite score) | S | Prerequisite for percentile scoring & results dashboard |
| 0.4 | Mobile CSS pass (panels → collapsible sheets; touch targets) | M | Zero responsive rules today; mobile is the viral audience |
| 0.5 | JSON results export + schema version | S | Cheapest credibility/share win; enables 0.3 analytics |

### P1 — Differentiators (~2–4 weeks)
| # | Item | Effort | Rationale |
|---|---|---|---|
| 1.1 | Bottleneck-intersection visualization (CPU/GPU crossing overlay) | M | The project's best idea, made visible |
| 1.2 | Stage-registry refactor of BenchmarkController | M | Converts all future stages from rewrites to additions |
| 1.3 | Memory-bandwidth stage + OPFS disk stage | M | Completes the "universal profiler" claim; pure JS |
| 1.4 | Post-run results dashboard (charts from existing Log data) | M | Data already collected; currently text-only |
| 1.5 | Percentile scoring ("beat X% of <GPU> runs") | M | Clones 3DMark's comparison moat; needs 0.3 |
| 1.6 | Share card (PNG + Web Share API) + deep links | M | Distribution engine |
| 1.7 | PWA offline + self-hosted fonts + score outbox | S–M | Kiosk/demo credibility; removes CDN dependency |

### P2 — Flagship (~1–2 months, capability-gated)
| # | Item | Effort | Rationale |
|---|---|---|---|
| 2.1 | WebGPU GPGPU compute stage (+ `timestamp-query` GPU timing) | L | Technical flagship; ~88% availability verified |
| 2.2 | Rust/WASM SIMD physics stage (single-threaded, per RUST_SETUP.md) | L | Completes CPU-SIMD leg; CI + dual-impl cost accepted |
| 2.3 | i18n scaffold + first 2 locales | M | Grows leaderboard pool (network effect) |
| 2.4 | Accessibility pass (ARIA, focus traps, reduced-motion results mode) | M | Compliance + broader score pool |
| 2.5 | Profiler "readiness report card" UI (WebGPU/AI/RT readiness from data already collected) | S | Free differentiator; data exists in `profiler.js` |

### P3 — Community & growth (ongoing)
- Embeddable widget/iframe API (cite-flywheel), run attestation/verified badges, hardware-pairing database, accounts, AI-inference stage (option value), celestial events / sound design (guide's existing wishlist — polish, not strategy).

### Explicitly rejected / deferred
- Alternative physics workloads (fluid/cloth): dilutes brand; revisit only via stage registry if community demands.
- Accounts/auth now: maintenance burden without traffic.
- AI/ML inference stage now: heavy deps for a one-person project; WebXPRT precedent says the category exists, but P2 flagship items have better effort-to-distinction ratios.
- Migrating rendering to Three.js WebGPURenderer: composer/post-FX stability is a hard-won lesson (guide §4.1); keep WebGPU as an additive module.

---

## 8. Risks & Constraints

1. **One-person project** (README §About): every P0/P1 item must be low-maintenance; prefer stdlib/native APIs over deps; the stage registry (1.2) is the key leverage point that keeps future work additive.
2. **Stability-first rule** (guide §2): all new stages must be capability-gated and additive; never alter the existing gauntlet's measurement path (scoring comparability would break).
3. **Score noise:** browser benchmarks are inherently noisy (thermal, scheduling, power state). Mitigations already in code (trimmed mean, warmup, validity gates) must be *surfaced* to users, and mobile-specific tuning (shorter stages) considered.
4. **Hosting ceiling:** GitHub Pages blocks COOP/COEP (SAB, WASM threads) and hosts no backend. The P0 backend deployment is also the path to eventually unlocking SAB-based optimizations.
5. **Doc drift:** PROJECT_NEBULA_GUIDE.md claims SharedArrayBuffer usage (§4.2) that the code does not implement; `package.json` name is stale (`nebula-ausp-fresh`); duplicate `nebula-ausp-fresh/` tree exists in-repo. Reconcile before external contributors arrive.
6. **Anti-abuse before popularity:** UserBenchmark's reputation collapse shows a public leaderboard without attestation/rate-limiting is a liability. 0.2 is not optional if 1.5/1.6 ship.

---

## 9. Bottom Line

Nebula AUSP's Phase 1 engineering is stronger than its public positioning suggests: adaptive calibration, statistical validity gates, and CPU/GPU bottleneck attribution are genuine differentiators that no fetched competitor combines. The project's ceiling is set by three things, in order: **(1) getting a real backend deployed so scores can be shared at all, (2) making the bottleneck story visible and the rigor legible, and (3) the WebGPU compute flagship.** Rust/WASM is feasible as scoped — single-threaded, SIMD-gated, additive — but should follow WebGPU, not precede it.
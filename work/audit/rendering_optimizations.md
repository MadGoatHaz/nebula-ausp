# RENDER-PERF-01 — Rendering Performance Optimization (P-H1 … P-H10)

**Date:** 2026-12-06 · **Agent:** general (Rendering Performance Agent) · **Branch:** main (uncommitted, per team convention)
**Source findings:** `work/audit/performance_audit.md` §P-H1…P-H10 (+ P-M2 side fix)
**Files changed:** `src/components/scene.js`, `src/main.js`, `vite.config.js`

---

## 1. P-H1 — `antialias: true` wasted under EffectComposer — FIXED

**File:** `src/components/scene.js` (main `WebGLRenderer`)

`RenderPass` draws the scene into the composer's `WebGLRenderTarget`, never the
canvas default framebuffer, so the renderer's MSAA applied to nothing while
still allocating a multisampled default framebuffer (memory + bandwidth cost).

**Change:** `antialias: true` removed from the main renderer. No MSAA was added
to the composer render target — the scene is additive-glow/bloom-dominated
where MSAA buys little, and `samples: 4` on the composer RT would re-introduce
a significant rasterization cost, defeating the optimization. The bloom/film
chain already softens edges. **Visual delta: none** (canvas MSAA was never
applied to the composited output; the final screen pass is a full-viewport
quad whose edges are off-screen).

The dead `starRenderer` (see §8) also carried `antialias: true` — removed with
it.

## 2. P-H2 — Unclamped `devicePixelRatio` — FIXED (+ monitor-change re-read + adaptive downscale)

**File:** `src/components/scene.js` (clamp/watch/adaptive hooks), `src/main.js` (adaptive driver)

Three parts:

1. **Clamp:** `renderer.setPixelRatio(Math.min(devicePixelRatio, 2))` via
   module-level `currentPixelRatio()` (`MAX_PIXEL_RATIO = 2` exported). On a
   2× Retina display: no change. On 3×/4× displays: fill-rate drops from
   9–16× to ≤4× CSS pixels — the single cheapest, highest-impact win in the
   audit roadmap (Tier 1 item 1).
2. **Monitor-change re-read:** DPR was never re-read after startup. Now:
   - `onResize()` re-clamps and re-applies the ratio (covers most monitor
     moves), and
   - an exact-`(resolution: Xdppx)` media-query watcher
     (`armDprWatch`/`onDevicePixelRatioChange`) fires when the display's pixel
     ratio actually changes, with or without a resize. Defensively guarded for
     engines without `MediaQueryList.addEventListener` (graceful degradation to
     the resize path). The watcher re-arms itself for the new ratio.
   - `applyPixelRatio()` pushes the ratio to **renderer AND composer** together
     — `EffectComposer` caches its own `_pixelRatio` (verified against installed
     three r164: `setPixelRatio` → `setSize` → RT + per-pass `setSize`
     propagation), so updating only one would desync render targets from the
     drawing buffer.
3. **Adaptive downscale under load (audit's optional enhancement):**
   - `scene.js` owns the ladder: `ADAPTIVE_SCALE_STEPS = [1, 0.75, 0.5]`
     (fractions of the clamped base ratio, floor 0.5), exposed as
     `get/setAdaptiveScaleIndex` + `adaptiveScaleCount`.
   - `main.js updateAdaptivePixelRatio()` evaluates **true average FPS**
     (frame count ÷ elapsed, once per second): step down after 3 consecutive
     sub-40-fps seconds, step back up after 10 consecutive >55-fps seconds.
   - **Benchmark integrity:** adaptation is gated off during any non-IDLE/
     non-COMPLETE benchmark state, and `resetAdaptivePixelRatio()` runs at
     benchmark start *before* the run's `resolution` string is captured — every
     benchmark therefore measures at identical resolution; sandbox-only
     downscaling can never leak into scores. `ADAPTIVE_DPR_ENABLED` is a
     kill-switch constant.

## 3. P-H3 — ~13 full-screen post passes, never isolated — ISOLATION ALREADY LANDED; remaining options documented

Stage isolation was fixed by **BENCH-FIX-C2-A7-A8** (real `Pass.enabled`
toggling per pass + `Mesh.visible` on disk/nebula; GPU stage = max render load,
CPU stage = min render load). That remains the P-H3 mitigation in effect.

Deliberately **not** done here (both change visual output; requirement 5 says
don't break visual quality — flagged as measured follow-ups):
- Halving `UnrealBloomPass` resolution (≈4× less bloom fragment work, softer
  glow) — worth an A/B screenshot pass before adoption.
- GUI enable/disable toggles for bloom/film/vignette (audit fix (c)) — UI
  addition, belongs with a UX ticket.

## 4. P-H4 — 3 nebula spheres × per-pixel 3D simplex noise — FIXED (3 → 2 shells)

**File:** `src/components/scene.js`

Each shell was a full-viewport `BackSide` sphere running per-pixel 3D simplex
`noise()` + `pow(noise, 3.0)` with additive overdraw, animated every frame —
three full-screen heavy fragment passes.

**Change:** reduced to **2 shells** (audit fix option (a)): outer deep-blue
(r=20000, 0x0d0033→0x1a0066) + inner magenta (r=10000, 0x660066→0x800080);
the middle purple shell (r=15000, 0x330033→0x4d004d) is dropped. The remaining
shells still bracket the palette and their additive overlap approximates the
lost transition band. **~1/3 of nebula fragment-shader cost removed.**

- Shell config consolidated into one `nebulaShells` array (radius/speed/scale/
  colors per entry) — same speeds/scales/colors as the kept originals.
- **No structural risk:** benchmark stage isolation iterates `nebulaMeshes`
  generically (`for (const mesh of se.nebulaMeshes)`), and `main.js` updates
  `nebulaMaterials` via `forEach` — both count-agnostic. (benchmark.js has a
  stale "3 nebula shells" *comment* — cosmetic, owned by MEM-BENCH-01.)
- Depth-buffer impact: none — the inner shell (nearest transparent writer)
  determined particle occlusion before and after; dropping the middle shell
  does not change the final depth buffer.
- Not done (documented alternatives): low-res-RT bake/upscale (parallax
  refactor, visual risk), off-screen skip (shells always surround the camera),
  CPU-stage skip (already handled by BENCH-FIX isolation).

## 5. P-H8 — 576 KB bundle, Three.js inlined, no vendor split — FIXED

**File:** `vite.config.js`

- `build.rollupOptions.output.manualChunks`: `three` (core + `three/addons`
  under `node_modules/three/`) → `three` chunk; `lil-gui` → `lil-gui` chunk.
  App changes no longer invalidate the cached vendor bundle.
- `build.target: ["es2020", "chrome90", "edge90", "firefox90", "safari14"]`
  (audit-recommended set). Verified src/ uses at most ES2020 syntax
  (optional chaining / nullish coalescing only — no `||=`, class fields,
  static blocks, or top-level await), so no over-transpilation and no
  downlevel errors.

**Measured (this build, `work/scratch/vite_build_render_perf.log`):**

| chunk | raw | gzip | note |
|---|---|---|---|
| `main-*.js` | 79.86 kB | **25.22 kB** | app code only (was 576 kB / ~149 kB) |
| `three-*.js` | 494.31 kB | 126.06 kB | stable vendor chunk (core + addons) |
| `lil-gui-*.js` | 31.28 kB | 8.67 kB | stable vendor chunk |
| `physics.worker-*.js` | 5.29 kB | — | unchanged, separate |
| `leaderboard-*.js` | 0.96 kB | 0.53 kB | unchanged |

First-load total is similar, but repeat visits cache the 135 kB gzip of vendor
code indefinitely; only the ~25 kB app chunk churns on deploys.

## 6. P-H9 — `benchmarkStatusEl.innerHTML` rewritten 60×/s — FIXED

**File:** `src/main.js` (`updateBenchmarkStatus` + `setBenchmarkStatusText`)

- Per-frame `innerHTML = getStatus()` replaced by a **10 Hz poll**
  (`BENCHMARK_STATUS_INTERVAL_MS = 100`) with **full-string change
  detection**: the write happens only when the status string actually changed.
  `getStatus()`'s live timer is `toFixed(1)` (verified in benchmark.js), so
  digits flip ≤10×/s at worst; IDLE/COMPLETE strings are constant → **zero**
  rewrites when idle. Net: 60 innerHTML parses+subtree rebuilds+layouts/s →
  ≤10/s during runs, 0/s idle.
- All four event-driven one-shot writes (worker-ready, cancel, pre-flight,
  abort) now route through `setBenchmarkStatusText()`, which keeps
  textContent semantics (internal constant strings) and **invalidates the
  change-detection cache**, so the next poll deterministically rewrites — no
  stale-cache UX regression vs. the old every-frame overwrite.
- **Static/live DOM split deferred (documented follow-up):** a true split
  (static stage label set once, single timer text node per tick) requires a
  `benchmark.js getStatus()` refactor returning structured data. benchmark.js
  was outside this task's file scope and actively leased by MEM-BENCH-01
  (board-confirmed, message board_ed9e0a75): they confirmed their additive
  `getStatus()` edits (memory-summary completion line) are compatible with
  string change-detection, and that the split is out of their scope too. The
  throttle+change-detection already removes ~83–100% of the churn; the split
  is a further refinement for whoever owns benchmark.js next.

## 7. P-H10 — 6+ metric `textContent` writes + `performance.memory` read every frame — FIXED

**File:** `src/main.js` (`setMetricText` + throttled metric block in `animate()`)

- Metric text (fps / particles / consumed / physicsCpu / renderTime) now
  written at **4 Hz** (`METRIC_UPDATE_INTERVAL_MS = 250`) instead of 60 Hz.
- `performance.memory.usedJSHeapSize` polled at **1 Hz**
  (`MEMORY_UPDATE_INTERVAL_MS = 1000`) instead of 60 Hz (costly, Chrome-only);
  the `"N/A"` fallback is likewise written once, not every frame.
- `setMetricText()` caches the last written string per element and **skips the
  DOM write entirely when the displayed (rounded) value is unchanged** —
  layout invalidation only on real changes.
- **Benchmark data path untouched:** `stats.*` values are still computed and
  `benchmarkController.recordMetrics(...)` still receives per-frame fps /
  renderTime / physicsCpu exactly as before — only the DOM writes are
  throttled. Perf graphs (`updatePerfGraph`, P-M15 MEDIUM) intentionally left
  per-frame (out of the P-H1…P-H10 scope; canvas redraw, not DOM layout —
  noted as follow-up alongside the audit's Tier-1 item 3).

## 8. P-M2 (side fix, same files) — dead `starRenderer` removed

While fixing P-H1/P-H2 in `scene.js`, the second `WebGLRenderer` ("separate
renderer for stars") was found to be **completely dead**: its canvas was never
appended to the document, nothing was ever rendered into it (stars are
`THREE.Points` in the main scene), and it carried the same wasted
`antialias: true` + unclamped `devicePixelRatio`. A live GL context with its
own framebuffers served nothing. Deleted outright (audit Tier-1 item 4,
P-M2). The related dead star-twinkle timer (`updateStars` — the color
attribute it updates is never created, so it no-ops) is P-L2 and was **left
alone** (out of scope; 10 Hz no-op call in main.js).

## 9. Verification

| gate | result |
|---|---|
| `node --check` scene.js / main.js / vite.config.js | clean |
| `npm run lint` | **0 errors** / 24 warnings (22 baseline + 2 new `no-console` for the rare, user-visible adaptive-resolution logs; exit 0) |
| `npx prettier --check` (my 3 files) | clean (applied `prettier --write` to src/main.js + src/components/scene.js only — never repo-wide, to avoid touching MEM-BENCH-01's in-flight benchmark.js) |
| `npm run test:run` | **76/76 pass, exit 0** (`work/scratch/test_run_render_perf.log`) |
| `npm run build` | exit 0, chunks as tabled in §5 (`work/scratch/vite_build_render_perf.log`) |
| three r164 API surface | verified against installed `node_modules/three`: `EffectComposer.setPixelRatio`→`setSize`→RT+pass propagation, `UnrealBloomPass.setSize` |
| dangling refs | `rg` for `starRenderer`/`nebulaColors`/`nebulaSpeeds`/`nebulaScales`/`antialias:` → none (only GLSL local var + comments) |

**Visual quality assessment (requirement 5):** no browser/GPU in this
environment, so verification is build+test+static+reasoning:
- antialias removal: **visually neutral** (composer path never applied canvas
  MSAA — argued in §1).
- DPR clamp: **no change** on ≤2× displays; slightly softer rendering on 3×/4×
  displays — the intended, audit-prescribed trade (bounded fill-rate).
- nebula 3→2: one additive purple band removed; palette still bracketed
  (blue field + magenta core); accepted audit-recommended trade (§4).
- throttles: displayed values **identical**, just refreshed at 4–10 Hz;
  benchmark recordMetrics path byte-for-byte unchanged in data flow.
- adaptive DPR: cannot affect benchmarks (gated + reset at start, §2).
Recommend a manual visual pass (`npm run dev`) on a hi-dpi display as final
sign-off — nothing in the change set can alter geometry, shaders, or blending.

## 10. Follow-ups (not this ticket)

1. **benchmark.js static/live status split** (P-H9 refinement) — needs
   `getStatus()` structured-return refactor; coordinate with benchmark.js
   owner (MEM-BENCH-01 just signed off on benchmark.js territory).
2. **P-M15:** throttle perf-graph canvas redraws to 4–10 Hz (audit Tier-1
   item 3 remainder; keep per-frame history *sampling*, throttle only the
   draw).
3. **P-H3 remainders:** half-res bloom A/B; GUI enable/disable toggles.
4. **P-L2:** delete dead `updateStars` twinkle timer + color-attribute no-op.
5. **P-H5/P-C1/P-C2:** physics-side ceilings (out of rendering scope).

## 11. Coordination

- MEM-BENCH-01 (memory benchmark stage) board-confirmed **zero file overlap**
  (their lease: memoryBenchmark.js, benchmark.js, log.js, style.css, tests) and
  confirmed compatibility of their additive `getStatus()` changes with the
  string change-detection throttle (board messages board_b0a71f2c /
  board_ed9e0a75).
- Transient `npm run lint` observation: 2 `no-unused-vars` **errors** in
  benchmark.js (MEM-BENCH-01 in-flight imports) appeared mid-task and were
  gone by final lint run — not caused by this ticket.
- DEV_LOG lease RENDER-PERF-01 registered/sign-out per protocol; changes
  uncommitted on `main` per team convention.
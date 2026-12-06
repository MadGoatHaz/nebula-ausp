# Memory Bandwidth Benchmark Stage — Implementation Audit (MEM-BENCH-01)

**Date:** 2026-12-06
**Agent:** general (Benchmark Feature Agent)
**Task:** Implement a memory bandwidth benchmark stage (Phase 3 / feature_expansion_plan.md §5.1 "Memory bandwidth", roadmap 1.3)
**Status:** COMPLETE — full suite green, production smoke verified

---

## 1. Summary

Added a fifth benchmark stage that measures **system memory bandwidth** (sequential
copy / read / write throughput in GB/s) and **random-access latency** (ns/hop via
pointer chase), using only plain TypedArrays — no privileged memory APIs
(`performance.memory` is size-only and Chromium-quantized; raw bandwidth needs
none of it). The stage is **additive and diagnostic**: it runs after the Combined
gauntlet stage, its results are surfaced in the UI/log, and the final score
formula is deliberately untouched (stability-first rule, feature_expansion_plan.md
§8.2 — existing score comparability must not break).

### Files changed

| File | Change |
|---|---|
| `src/core/memoryBenchmark.js` | **NEW** — standalone microbenchmark module (bandwidth + latency, stability, abort, allocation fallback) |
| `src/core/benchmark.js` | `State.GAUNTLET_MEMORY` inserted (COMPLETE renumbered 5→6; only `State.IDLE` is consumed outside this module), `results.memory` block, `memoryBenchmarkOptions()`, `runMemoryTest()`, Combined-stage routing, `update()` no-op guard, `getStatus()` 5-stage numbering + completion memory line |
| `src/core/log.js` | `addStage()` — additive memory fields (Copy/Read/Write GB/s, latency ns, std devs); existing stages' output byte-identical |
| `src/style.css` | `#info-panel .memory-result` rule for the completion summary line |
| `tests/unit/memoryBenchmark.test.js` | **NEW** — 17 tests (helpers, shape, scaling, allocation fallback, abort, progress) |
| `tests/unit/benchmark.test.js` | **NEW** — 10 tests (enum, results shape, routing, isolation calls, cancel guards, score-formula-unchanged, scaling) — jsdom + `vi.mock` of the benchmark module |
| `work/scratch/mem_bench_smoke.mjs` | **NEW** — production-size smoke (192 MB working set + controller E2E) |
| `work/scratch/chase_probe.mjs`, `chase_probe2.mjs` | **NEW** — latency-honesty probes used to diagnose the §5 bug |

No changes to `src/main.js` (the stage self-manages inside the controller; all UI
surfacing goes through `getStatus()` + `log.addStage()`), `server.js`, database, or
leaderboard schema.

---

## 2. Module design (`src/core/memoryBenchmark.js`)

### Exports

- `MEMORY_BENCHMARK_DEFAULTS` (frozen): 64 MB per sequential buffer
  (src+dst = 128 MB streamed per copy pass — above any consumer CPU's LLC),
  64 MB chase array, 5 bandwidth iterations + 1 warm-up pass, 3 latency
  iterations, 1M-hop latency warm-up, 150–1000 ms timed chase window,
  65536-hop chunks. **Working set = 192 MB ≥ the 100 MB design requirement.**
- `runMemoryBenchmark(options)` → Promise<results>
- `buildPointerChase(elementCount, random, target?)` — single-cycle permutation builder
- `verifyChaseLayout(chase, hops)` — degenerate-layout guard (§5)
- `mulberry32(seed)`, `trimmedMean(values)`, `populationStdDev(values)` — testable helpers

### Measurements

| Metric | Method | Bytes counted |
|---|---|---|
| **Copy GB/s** (headline) | `dst.set(src)` — engine bulk-transfer path | read+write (2× buffer) |
| **Read GB/s** | sum-accumulation loop; checksum returned/consumed (defeats DCE) | buffer size |
| **Write GB/s** | `dst.fill(1 + i*0.25)` — iteration-varying pattern (defeats caching) | buffer size |
| **Latency ns/hop** | pointer chase over a single-cycle random permutation of an `Int32Array`; every hop is a dependent load with an unpredictable address (prefetcher-resistant); chunked timing loop bounded by min/max duration | — |

Stability: warm-up passes (JIT + page priming), repeated iterations, trimmed means
(same 15% semantics as `benchmark.js`), plus min/max/stdDev of raw samples for
surfacing. `dst.fill` values vary per iteration; `src` is pre-filled with a
deterministic finite pattern (`(i % 2048) / 2048` — no NaN/Inf/denormal hazards).

### Robustness & isolation contract

- **Abort**: `options.shouldAbort` polled between phases/iterations — a cancelled
  benchmark stops promptly instead of burning seconds.
- **Yielding**: `setTimeout(0)` between iterations keeps the UI responsive; the
  synchronous passes (<100 ms each at default sizes) naturally stall rAF, which
  keeps the measurement pure.
- **Allocation fallback**: `RangeError` (browser allocation-budget exhaustion)
  halves sizes (MB-aligned, 4 KB floor) and retries up to 2×; non-RangeError
  propagates immediately. Factories injectable for tests.
- **Working-set cap**: `maxTotalBytes` scales buffers proportionally (best-effort;
  discarded if the scaled size would fall below the honored minimum).
- **Purity**: no DOM/renderer/worker access; buffers are closure-local and
  GC-eligible on return (result holds only numbers/samples).

---

## 3. Controller integration (`src/core/benchmark.js`)

Flow: `… GAUNTLET_COMBINED → evaluateStage() → runMemoryTest() → complete()`.

`runMemoryTest()`:

1. **Isolation**: `applyStageSceneConfig({ postProcessing: false, heavyVisuals: false })`
   (minimal render load) + `setParticleCount(0)` (physics idle — worker supports
   0; documented at physics.worker.js:162) + baseline BH mass, all worker-confirmed
   through the existing `onStateChange`/coordinator path before any allocation.
   GAUNTLET_MEMORY is deliberately absent from `setParticleCount`'s ramp list
   (direct transition, no visual ramp needed).
2. **Scaling**: `memoryBenchmarkOptions(memGb)` scales buffers from
   `navigator.deviceMemory` (quantized 0.25/0.5/1/2/4/8): ≤2 GB → 0.25× (16 MB),
   ≤4 GB → 0.5× (32 MB), else/unknown → full 64 MB. 8 MB floor per buffer.
3. **Cancel guards**: state checked after every await and via `shouldAbort`
   inside the benchmark — a cancelled run never reaches `complete()`.
4. **Failure handling**: allocation failure logs `Memory Test failed: …` (danger)
   + `log.addEvent("error", …)`, keeps `results.memory` zeroed, and **still
   completes** — the gauntlet stages hold valid data; a memory-constrained tab
   must not invalidate the whole run.
5. **Results**: `results.memory = { completed, copyGbs, readGbs, writeGbs,
   latencyNs, copyStdDevGbs, latencyStdDevNs, iterations, latencyIterations,
   bufferSizeMb, latencyArrayMb, durationMs }`; stage logged via
   `log.addStage({ name: "Memory Bandwidth", particles: 0, quality: "simple", … })`.

`update()` returns early for GAUNTLET_MEMORY (the stage runs fixed iterations,
not a wall-clock window). `recordMetrics` keeps pushing harmless samples.

**Scoring decision:** `finalScore = gpu_score + cpu_score + combined_score`
unchanged — memory results are diagnostic. Verified by test
(`runMemoryTest() records results…` asserts finalScore 8100 from gauntlet-only
inputs) and by smoke. Persisting per-stage results (including memory) to the DB
is the separate P0.3 ticket; the leaderboard schema is untouched.

### UI surfacing

- **Live status** (`getStatus()`, rendered by main.js's existing throttled
  `benchmarkStatusEl` write — compatible with RENDER-PERF-01's 10 Hz throttle):
  progress renumbered `(1/5)…(5/5)`; memory stage shows
  "Memory Bandwidth Test (5/5) — Streaming typed arrays through RAM..." (no
  time-left counter).
- **Completion line**: `Test Complete!` + final score + (when the stage
  completed) `Memory: X GB/s copy · Y GB/s read · Z GB/s write · N ns latency`
  (`.memory-result` CSS rule).
- **Log panel**: stage start/phase/completion messages via `logMessage`.
- **Downloadable log**: `log.js addStage()` renders the memory fields; raw
  samples + std devs are in `results.memory` / `benchmarkStages` data.

---

## 4. Verification

| Gate | Result |
|---|---|
| New unit tests | 27/27 pass (17 module + 10 controller integration) |
| Full suite | **103/103 pass** (76 pre-existing + 27 new), exit 0 |
| `npm run lint` | 0 errors; 24 warnings = 22 baseline + 2 `no-console` in **main.js from RENDER-PERF-01's concurrent in-flight edits** (their lease; my files contribute only the pre-existing `consistent-return` warning in benchmark.js) |
| `npm run format:check` | clean |
| `node --check` | memoryBenchmark.js, benchmark.js, log.js clean |
| `npm run build` | exit 0 |
| Production smoke | `work/scratch/mem_bench_smoke.mjs` → `mem_bench_smoke.log`: **PASS** |

### Smoke reference numbers (dev machine: Ryzen 9 5950X, L3 2×32 MB, DDR4)

Default 192 MB working set: copy **47.6 GB/s** (sd 0.8), read **6.6 GB/s**
(JS-loop-throughput bound), write **17.4 GB/s**, latency **46.95 ns/hop**
(sd 1.42) — consistent with independent probes (48 ns at 64 MB, 10.1 ns at
16 MB, 7.5 ns at 1 MB, 68 ns at 256 MB; distinct-position proofs confirmed
full scatter). Controller E2E with `memory: 2` scaling: 16 MB buffers,
latency **9.51 ns/hop** (L3-resident — size-dependence proves honesty),
finalScore unchanged, state COMPLETE. Stage duration ≈ 0.9 s (default) /
0.6 s (scaled) — acceptable for a 5th stage.

---

## 5. Finding F-MEM-1: unwired chase layout (CAUGHT PRE-SHIP, FIXED)

**Symptom:** production smoke reported latency **1.21 ns/hop** — L1 self-load
speed — identically for 64 MB and 16 MB chase arrays (size-insensitive →
physically impossible for a real random chase; independent probes measured
48/10 ns on the same hardware).

**Diagnosis:** instrumented `chaseTimed` (trajectory sampling) showed
`trajDistinct: 1, trajHead: [0,0,0,0,0]` — the chase was a **1-cycle self-loop
at index 0**. `allocateBuffers` returns a zero-filled `Int32Array`, and
`runMemoryBenchmark` never installed the permutation: `buildPointerChase` was
exported and unit-tested but **not wired into the runner**. `chase[0] = 0` →
every "hop" reloaded index 0 from L1. The unit tests missed it because their
latency bounds were loose (`> 0, < 1e6` ns).

**Fix (two layers):**
1. `runMemoryBenchmark` now builds the layout in place before the latency
   phase: `buildPointerChase(chase.length, mulberry32(seed), chase)` — new
   optional `target` parameter avoids a second full-size allocation.
2. **`verifyChaseLayout(chase, hops)` guard**: chases one chunk's worth of
   hops and requires every position distinct (a single-cycle permutation of
   length N visits N distinct positions from any start; any shortfall proves a
   degenerate layout). Throws loudly → controller logs `Memory Test failed`
   instead of reporting garbage. Unit-tested against the zero-filled array and
   a 64-element short-cycle array (both reject), real layouts (accept).

**Post-fix:** 46.95 ns/hop @ 64 MB, 9.51 ns/hop @ 16 MB — size-dependent,
matching independent probes. **Lesson recorded:** benchmark measurements need
physical-plausibility sanity checks (size-dependence, order-of-magnitude vs
known hardware), not just shape assertions; the smoke script now encodes them.

---

## 6. Limitations & caveats

1. **JS-visible bandwidth**: the read pass is bound by JS loop throughput
   (~6.5 GB/s here), not DRAM; copy/write use engine bulk paths (closest to raw
   hardware). Label results "JS-visible" in any external comparison.
2. **Write-allocate**: `fill` logically moves N bytes; hardware may move ~2N
   (read-for-ownership). Reported numbers are logical bytes.
3. **Residual render load**: the rAF loop keeps running during the stage
   (minimal scene, 0 particles). Fully pausing rendering would require
   main.js changes (RENDER-PERF-01's lease) — deferred; impact is small
   relative to 192 MB of streaming traffic.
4. **Device-memory scaling is best-effort**: `navigator.deviceMemory` is
   Chromium-only and quantized; the RangeError halving fallback covers the rest.
5. **Timer clamping**: browser `performance.now()` resolution (≥5 µs in
   Chrome) is negligible against ≥1 ms measurement passes at default sizes;
   `toGbs` floors elapsed at 1 µs so tiny-buffer tests can't produce Infinity.
6. **Latency includes TLB effects** (4 KB pages; hugepages not controllable
   from JS) — part of real-world random-access cost, but noted.
7. **Score**: memory is diagnostic-only; no leaderboard/DB schema change.

## 7. Follow-ups

- Per-stage results → DB + results dashboard (plan P0.3 / 1.4) — `results.memory`
  is already shaped for this.
- Stage-registry refactor (plan 1.2) would make this stage's wiring pattern
  reusable for the OPFS disk stage (1.3 companion) and WebGPU stages (2.1).
- Mobile-tuned stage durations (plan §8.3): the memory stage is already
  duration-flexible (iteration counts, not fixed windows).
- Cross-engine latency validation (Firefox/Safari timer + cache behavior) when
  a real device matrix is available.

## 8. Reproduction

```bash
npx vitest run tests/unit/memoryBenchmark.test.js tests/unit/benchmark.test.js  # 27 tests
npm run test:run                                                                  # 103/103
node work/scratch/mem_bench_smoke.mjs                                             # production smoke
node work/scratch/chase_probe.mjs                                                 # latency honesty probes
```
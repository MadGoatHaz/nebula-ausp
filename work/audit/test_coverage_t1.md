# Test Coverage Report — T1 Core Unit Tests

**Task:** TEST-T1-UNIT (testing report Phase 2, T1 — core module unit tests)
**Agent:** general (Unit Test Agent)
**Date:** 2026-12-06
**Result:** 58/58 tests pass (48 new + 10 pre-existing), `npm run test:run` exit 0.

---

## 1. Test inventory

| File | Env | Tests | Module under test |
|---|---|---|---|
| `tests/unit/log.test.js` | jsdom | 13 | `src/core/log.js` |
| `tests/unit/database.test.js` | node | 10 | `src/core/database.js` (in-memory SQLite) |
| `tests/unit/profiler.test.js` | jsdom | 7 | `src/core/profiler.js` (mocked browser globals) |
| `tests/unit/validation.test.js` | node | 18 | `src/validation.js` |
| `tests/unit/constants.test.js` (pre-existing) | node | 3 | `src/core/constants.js` |
| `tests/integration/api.smoke.test.js` (pre-existing) | node | 7 | `server.js` API smoke |

### log.test.js (13)
init state · start() header/system-info/benchmark_start event · start() conditional
capability lines omitted · generateSessionId() format + uniqueness ·
**M12/A23 LIVING TEST** (double session-id generation) · addEvent() typed events ·
addEvent() ERROR/WARNING content rendering · addStage() formatting + stage_complete ·
addDetailedMetrics() · calculateMetricsStats() null + math · complete() score/duration/event ·
**H4/A13 LIVING TEST** (non-idempotent complete) · download() blob/anchor/cleanup/event.

### database.test.js (10)
table + index creation · insertScore full-field persistence · insertScore NULL mapping +
system-object contract · getTopScores DESC order + global ranks · default limit 10 ·
explicit limit · **SQL limit semantics documentation** (0 → empty, negative → unbounded;
server.js `clampLimit` is the S-H5/H2 guard) · getStatistics empty · getStatistics
aggregates · getScoreById/getScoresByGpu/getScoresByCpuCores (**TEST-T1-F1** documented).
All tests run against `:memory:` — the working-tree `leaderboard.db` is never touched.

### profiler.test.js (7)
CPU/memory/screen/network basics · userAgent regex fallback · high-entropy
userAgentData path · **WebAssembly detection + TEST-T1-F2 LIVING TEST** (malformed SIMD
probe) · WebGL debug-renderer fallback + WebGL2 capabilities · WebGPU null-adapter path ·
**M10/A22 LIVING TEST** (spec-compliant adapter mock; `adapter.info` misuse documented).

### validation.test.js (18)
sanitizeText ×3 (**TEST-T1-F3** documented) · validateName ×4 · validateScore ×4 ·
validateSystem ×4 · validateSubmission ×3. Security-relevant assertions lock the
reject/strip contract for `<`, `>`, `&`, control chars, length/numeric bounds.

---

## 2. Living tests (known-bug documentation)

Suite convention: tests that lock in **current buggy behavior** are marked
`LIVING TEST` with the audit ID and an invert-when-fixed note. They keep CI green
while documenting defects until dedicated fix tickets land.

| Test | Audit ID | Defect locked in |
|---|---|---|
| log: `start() generates the session id twice…` | M12/A23 | `generateSessionId()` called twice per run → header id ≠ `benchmark_start` event id (correlation broken). Also uses deprecated `substr`. |
| log: `complete() is not idempotent…` | H4/A13 | Second `complete()` call duplicates FINAL SCORE sections + `benchmark_complete` events (invalid-run path in main.js). |
| profiler: `spec-compliant adapter — GPU info silently never read` | M10/A22 | Code reads non-standard `adapter.info` instead of `adapter.requestAdapterInfo()` → TypeError into catch → WebGPU GPU detection never works; `requestAdapterInfo` provably never called; speculative ray-tracing feature names never probed. |

## 3. NEW findings from this test pass

| ID | File | Finding | Severity guidance |
|---|---|---|---|
| **TEST-T1-F1** | `src/core/database.js` `getScoreById` | `ROW_NUMBER()` is evaluated **after** the `WHERE id = ?` filter, so the returned `rank` is **always 1** regardless of true global rank. Currently latent: `getScoreById` is an unused export (server.js computes rank with its own inline SQL). Any future consumer silently gets a bogus rank. Fix: rank via subquery or `COUNT(*) WHERE score > ?` (also addresses P-H7). | LOW (latent/dead code) — fix before reuse |
| **TEST-T1-F2** | `src/core/profiler.js` WASM SIMD probe | The hand-rolled SIMD probe module is **malformed** (function body missing `end` opcode; truncated custom section) → `new WebAssembly.Module()` throws on **every** engine ("section extends past end of the module"), even with full SIMD support → `hasWasmSIMD` is **permanently false**. Confirms and upgrades code_quality_report.md:153 ("fragile byte arrays") from fragile to broken. **Roadmap impact:** COMPREHENSIVE_AUDIT_REPORT.md §Phase 5 (Rust SIMD stage) plans to gate on `hasWasmSIMD` — that gate would never open. The threads probe byte array compiles on Node 26 (engine-dependent by design; not asserted to a fixed value). | MEDIUM — blocks a planned roadmap gate |
| **TEST-T1-F3** | `src/validation.js` `sanitizeText` | `CONTROL_CHARS_RE` lacks the `g` flag (unlike `MARKUP_CHARS_RE`), so `.replace()` strips only the **first** control character; subsequent control chars survive sanitization into stored system fields. Violates the module's documented "strip control characters" contract. Name path unaffected (`validateName` uses `.test()`, which is stateless). Fix: add `g` flag (one character). | LOW-MEDIUM — contract violation, limited XSS-adjacent surface |

---

## 4. Coverage (v8, from `coverage/lcov.info`, full suite run)

| File | Lines | Branches | Functions |
|---|---|---|---|
| `src/validation.js` | **100.0%** (68/68) | **100.0%** (73/73) | **100.0%** (6/6) |
| `src/core/constants.js` | **100.0%** (4/4) | n/a | n/a |
| `src/core/database.js` | **100.0%** (20/20) | 95.2% (20/21)¹ | **100.0%** (7/7) |
| `src/core/log.js` | **100.0%** (108/108) | 74.0% (54/73)² | **100.0%** (14/14) |
| `src/core/profiler.js` | 87.4% (90/103) | 55.8% (43/77)³ | **100.0%** (3/3) |
| `server.js` | 46.8% (37/79) | 47.6% (10/21) | 41.7% (5/12) — T3 scope |
| `src/core/benchmark.js` | 0% | 0% | 0% — T2 scope |
| `src/core/config.js` | 0% | 0% | n/a — T2 scope |
| `src/core/stateUpdateCoordinator.js` | 0% | 0% | 0% — worker-protocol test scope |

¹ Uncovered branch: `initializeDatabase` default-path (`dbPath ||` repo-root db).
² Uncovered branches are optional-field combinations in `addStage`/`addEvent`
   (e.g. `avgGpuTime` absent, `data.stack` absent variants); line coverage is 100%.
³ Uncovered lines are defensive catch blocks and rarely-taken WebGL2 sub-branches
   (e.g. `performance.memory` absent path, extension-miss branches).

**Baseline comparison** (pre-T1, `work/scratch/coverage_run.log`): server.js 47.6%
(unchanged — smoke only), validation.js 75.7% → **100%**, database.js 60% → **100%**,
log.js 0% → **100% lines**, profiler.js 0% → **87.4% lines**.

### Tooling observation (for the testing-infra agent — vitest.config.js is their lease)
The v8 **text reporter drops the `validation.js` and `constants.js` rows** from the
printed table in full-suite runs, even though their coverage data is correctly
collected (present in `coverage/lcov.info`, the HTML report, and the "All files"
aggregate). Numbers above are parsed from `lcov.info` to avoid the display bug.
Likely a vitest 5.1.2 text-reporter grouping issue with the single-file
`include: ["src/validation.js"]` pattern; data pipeline itself is sound.

---

## 5. Out of scope (deferred by plan)

- `benchmark.js` controller unit tests (T2 — needs main.js re-instrumentation, audit items 5-6).
- `stateUpdateCoordinator.js` tests (worker-protocol phase; 43-assertion scratch harness exists at `work/scratch/state_update_test.mjs`).
- server.js full route coverage (T3) + rate-limit bypass hook.
- Coverage `thresholds` block in vitest.config.js (testing report §1.5: add after T1/T2 land; `src/core/**` ≥ 70% target is now met for database/log/validation/profiler-lines).
- CI: `.github/workflows/deploy.yml` now runs `npm run test:run` as a deploy gate (CI-FIX-01); this suite is green for that gate.

## 6. Artifacts

- Test run log: `work/scratch/test_run_t1.log` (58/58 pass, exit 0)
- Coverage run log: `work/scratch/coverage_t1.log`
- Coverage data: `coverage/` (lcov + html)
- No `src/` or config files modified (lease scoped to `tests/unit/*` + this document).
# Bug Fixes — T1 (TEST-T1-F1 / TEST-T1-F2 / TEST-T1-F3)

**Task:** BUGFIX-T1 — fix the 3 source bugs found by the T1 unit-test pass
**Agent:** general (Bug Fix Agent)
**Date:** 2026-12-06
**Source:** work/audit/test_coverage_t1.md §3 (new findings)
**Result:** All 3 bugs fixed; full suite **76/76 pass, exit 0**; lint 0 errors
(22 baseline warnings unchanged); format:check pass.

| Finding | File | Status | Fixed by |
|---|---|---|---|
| TEST-T1-F1 | src/core/database.js `getScoreById` | FIXED (verified) | DB-OPT-01 under its active lease (deferred to them per lock-contention rule) |
| TEST-T1-F2 | src/core/profiler.js WASM SIMD probe | FIXED | BUGFIX-T1 (this task) |
| TEST-T1-F3 | src/validation.js `sanitizeText` | FIXED | BUGFIX-T1 (this task) |

---

## 1. TEST-T1-F2 — malformed SIMD probe (FIXED)

**Symptom:** `hasWasmSIMD` was permanently `false` on every engine, silently
blocking the Rust-SIMD roadmap gate (COMPREHENSIVE_AUDIT_REPORT.md §Phase 5).

**Root cause:** the hand-rolled probe module's code section declared size 9 and
consumed `[1, 7, 0, 116, 126, 252, 252, 252, 252]`; the trailing `0, 11` bytes
then parsed as a **custom section (id 0) of size 11 with zero bytes remaining**,
so `new WebAssembly.Module()` threw `section (code 0, "Unknown") extends past
end of the module (length 11, remaining bytes 0) @+29` on every engine —
reproduced on Node 26's V8 before the fix. The old array was also never a valid
SIMD probe in the first place (no v128 opcode in a decodable position).

**Fix (src/core/profiler.js):** replaced the byte array with a verified valid
module — a `() -> ()` function whose body executes
`v128.const i32x4 0 0 0 0; drop`:

```
magic + version | type section ()->() | function section |
code section { body size 21: locals=0, 0xFD 0x0C (v128.const) + 16 lane bytes,
0x1A (drop), 0x0B (end) }   — 43 bytes total
```

Detection contract preserved: engines without SIMD reject the `0xFD`-prefixed
opcode at compile time → catch → `hasWasmSIMD = false`; SIMD-capable engines
construct the module → `true`. The instance is never created (module
construction fully validates), same pattern as the threads probe below it
(threads probe was already valid — compiles on Node 26's V8 — left untouched).

**Test updated (tests/unit/profiler.test.js):** the documentation test inverted
per its own instruction — title now "...SIMD probe compiles on SIMD-capable
engines (TEST-T1-F2 FIXED)", assertion `expect(caps.hasWasmSIMD).toBe(true)`
(deterministic on V8 in the test environment).

**Verification:**
- Extract-and-compile check: the exact `Uint8Array.from([...])` bytes parsed
  back out of profiler.js = 43 bytes, `new WebAssembly.Module()` succeeds
  (post-prettier re-verified).
- Scoped vitest (jsdom): `hasWasmSIMD === true` — 7/7 profiler tests pass.

---

## 2. TEST-T1-F3 — sanitizeText stripped only the first control char (FIXED)

**Symptom:** `CONTROL_CHARS_RE` lacked the `g` flag, so
`.replace(CONTROL_CHARS_RE, "")` removed only the FIRST control character;
subsequent control chars survived sanitization into stored system fields —
violating the module's documented "strip control characters" contract.

**Fix (src/validation.js) — deliberate deviation from the audit's suggested
"add `g` flag (one character)":** adding `g` to the single shared regex would
make `validateName`'s `.test()` **stateful** — a g-flagged RegExp advances
`lastIndex` on each successful `.test()`, so a later call on a different string
could start past index 0 and MISS control characters, accepting invalid names.
Instead the fix follows the module's own existing two-variant convention (the
`MARKUP_CHARS_TEST_RE` / `MARKUP_CHARS_RE` pair directly below):

- `CONTROL_CHARS_TEST_RE` — non-global, used by `validateName().test()`
  (stateless; behavior identical to before).
- `CONTROL_CHARS_RE` — global, used by `sanitizeText().replace()` (strips
  EVERY control char — the actual F3 fix).

**Test updated (tests/unit/validation.test.js):** assertion inverted per its own
instruction — `sanitizeText("a<NUL>b<c>d&e<DEL>", 100)` now expects `"abcde"`
(previously locked the buggy `"abcde<DEL>"`); title now "...AND every control
char globally (TEST-T1-F3 FIXED)".

**Verification (work/scratch/validation_smoke.mjs → 9/9 PASS):**
- multi-control strip (NUL + DEL both removed) → `"abcde"`
- regression guards: markup strip, `&`+whitespace, NL/TAB strip + collapse,
  empty→null, length cap — all unchanged
- `validateName` statelessness ×5 alternating calls (lastIndex-pitfall guard)
- `validateSystem` gpu mid-field control char stripped
- `validateSubmission` end-to-end sanitize
- Scoped vitest: 18/18 validation tests pass.

---

## 3. TEST-T1-F1 — getScoreById rank always 1 (FIXED by DB-OPT-01, verified)

**Deferred at task start:** the DB-OPT-01 lease (work/DEV_LOG.md
@@@ ACTIVE_WORKERS @@@ + board) actively covered `src/core/database.js` AND
`tests/unit/database.test.js` — the exact F1 targets. The file was observed
growing 158 → 245 lines mid-task (their P-H7 refactor: `getRankForScore`
COUNT(*)+1 helper + `RANK_SQL` correlated subquery, `getTopScores` rewritten).
Per the lock-contention rule this task did not modify either file; board INFO
exchanged with DB-OPT-01 and the coordinator.

**Resolution:** DB-OPT-01 confirmed F1 was already covered inside their lease
(board RESULT): `getScoreById` no longer uses ROW_NUMBER-after-WHERE — it
fetches the row, then computes true global rank via `getRankForScore`
(`COUNT(*) + 1 WHERE score > ?`, O(log n) on idx_scores_score; single-row fetch
+ helper chosen over a correlated subquery for getScoreById — both yield the
same rank). Their test inversion: database.test.js `expect(byId.rank).toBe(3)`
(row score 100 of 100/200/300). Their smoke evidence:
work/scratch/db_opt_smoke.log.

**This task's verification:** the full suite (76/76, exit 0, run after their
inversion landed) includes the inverted database test — green. Formal
full-suite re-verification after DB-OPT-01 signs out remains their offered
follow-up; suite is green as of this writing.

---

## 4. Remaining LIVING TESTs (out of scope for BUGFIX-T1)

Still-locked documented defects, unchanged by this task:
- **M12/A23** (log.js): `generateSessionId()` called twice per run → header id
  ≠ benchmark_start event id; deprecated `substr`.
- **H4/A13** (log.js): `complete()` not idempotent → duplicated FINAL SCORE
  sections + events on second call.
- **M10/A22** (profiler.js): WebGPU detection reads non-standard
  `adapter.info` instead of `adapter.requestAdapterInfo()` → WebGPU GPU info
  silently never read. (Adjacent to the F2 edit site in the same file; no
  interaction — the F2 fix touched only the WASM probe block.)

## 5. Tooling observations (for future agents)

- **Escape-layer hazard:** tool-parameter content containing `\uXXXX` escape
  sequences can be transformed in transit (observed: single-backslash `\u0000`
  arriving as a real NUL byte in a match string; a written regex line landing
  with doubled backslashes, which silently changes a character-class regex's
  meaning). **Rule: after editing any file containing regex/string escapes,
  verify the bytes** (`od -c`, or an extract-and-compile script) before
  trusting the edit. The extract-compile snippet used for the WASM probe
  (parse the `Uint8Array.from([...])` numbers back out of the source and
  `new WebAssembly.Module()` them) is the recommended guard.
- Hand-typed WASM byte arrays are error-prone: the first F2 fix attempt
  carried 17 lane zeros instead of 16 (code section declared 23, content was
  24 → "reached end while decoding section length"). The extract-compile
  check caught it; prefer generating probe bytes from wat2wasm or verifying
  with that snippet.

## 6. Files changed (this task)

- `src/core/profiler.js` — SIMD probe replaced (F2)
- `tests/unit/profiler.test.js` — SIMD documentation test inverted
- `src/validation.js` — control-chars two-variant regexes (F3)
- `tests/unit/validation.test.js` — control-chars assertion inverted
- `work/audit/bug_fixes_t1.md` — this document
- `work/DEV_LOG.md` — lease registration + sign-out
- `work/scratch/test_run_bugfix_t1.log`, `work/scratch/validation_smoke.mjs`

## 7. Verification summary

| Gate | Result | Log |
|---|---|---|
| Scoped vitest (profiler + validation) | 25/25 pass, exit 0 | test_run_bugfix_t1.log |
| Full suite (`npm run test:run`) | **76/76 pass, exit 0** (7 files; includes DB-OPT-01's F1 inversion + their new WAL/cache/rank tests) | test_run_bugfix_t1.log |
| `npm run lint` | exit 0 (22 baseline warnings, unchanged) | test_run_bugfix_t1.log |
| `npm run format:check` | pass ("All matched files use Prettier code style!") | test_run_bugfix_t1.log |
| `node --check` ×4 edited files | clean | — |
| validation smoke (work/scratch/validation_smoke.mjs) | 9/9 PASS | test_run_bugfix_t1.log |
| SIMD probe extract-and-compile | 43 bytes, compiles | (inline, re-verified post-prettier) |

Changes uncommitted on main (repo convention).
# Nebula AUSP — Testing Setup (Phase T0/T1 Foundation)

**Date:** 2026-12-06
**Agent:** general (Testing Infrastructure Agent)
**Task:** Testing report Phase 2, items T0–T1 (`work/audit/testing_infrastructure_report.md`)
**Status:** COMPLETE — Vitest + Supertest framework live, first tests green, CI-gate-ready

---

## 1. Dependencies installed (devDependencies)

| Package | Version | Purpose |
|---|---|---|
| `vitest` | 5.1.2 | Test runner (native ESM, matches Vite 7 stack) |
| `@vitest/coverage-v8` | 5.1.2 | Coverage via V8 (no babel instrumentation) |
| `supertest` | 7.3.2 | HTTP assertions against the exported Express app |
| `jsdom` | 31.0.1 | DOM environment for future UI tests (Phase T6) |

ESLint 10 + Prettier 3 were already present (LINT-01) — verified `eslint.config.js`
and `.prettierrc` exist and conform; all new/edited files pass both.

## 2. `vitest.config.js`

- **Default environment: `node`** — server/API, core-logic, and future
  worker-protocol tests need no DOM.
- **jsdom for UI tests** via per-file docblock on the first line of a test
  file: `// @vitest-environment jsdom`. (Vitest 5 removed
  `environmentMatchGlobs`; per-file docblocks and the `projects` field are
  the supported mechanisms — verified against the installed vitest 5.1.2
  type definitions in `node_modules/vitest/dist/chunks/`, not guessed.)
- **Include:** `tests/**/*.{test,spec}.{js,mjs,cjs}`
- **Exclude:** `node_modules/**`, `dist/**`, `nebula-ausp-fresh/**`, `work/**`
- **Coverage:** provider `v8`, reporters `text` + `html` + `lcov`, output to
  `coverage/` (now gitignored). Scoped to the unit-testable layers:
  `server.js`, `src/core/**/*.js`, `src/validation.js`. Three.js-heavy UI
  (`main.js`, `scene.js`, `ui.js`) and the physics worker are deliberately
  out of scope until E2E/worker-test phases — the report states a repo-wide
  percentage is explicitly *not* a goal.
- **Thresholds intentionally not set yet** (suite is smoke-level; any real
  gate would fail). Plan per report §1.5: `src/core/**` ≥ 70% after T1/T2,
  `server.js` route coverage 100% after T3 — add a `thresholds` block then.

## 3. package.json scripts

```json
"test": "vitest",              // watch mode
"test:run": "vitest run",      // single run (CI gate candidate)
"test:coverage": "vitest run --coverage"
```

## 4. Test directory structure

```
tests/
  unit/          # pure-logic unit tests (node env)
    constants.test.js
  integration/   # API tests via Supertest (node env)
    api.smoke.test.js
  # future: unit/ui/ (jsdom docblock), worker protocol tests (T4),
  # e2e/ belongs to Playwright (T5), separate directory + tooling
```

## 5. Testability refactors (report T0 items 2 & 5)

### 5.1 `server.js` → `createApp(dbPath)` factory

- **Before:** module booted on import — top-level `init()` + `app.listen(3000)`
  ran every time the file was imported, making the API untestable without
  binding a real port.
- **After:** `export async function createApp(dbPath)` opens the database,
  builds the Express app (helmet → CORS allowlist → 10kb JSON body cap →
  rate limiters → all six routes, bodies byte-identical to the pre-refactor
  versions) and resolves `{ app, db }`. `db` is returned so tests can
  `await db.close()`.
- **Entry-point guard:** `init`/`listen` now run only when the file is
  executed directly (`node server.js`, `npm run dev:api`), detected via
  `import.meta.url === pathToFileURL(process.argv[1]).href`. Importing
  `server.js` (as the test suite does) has zero side effects.
- **Bonus (audit M33):** port is now `process.env.PORT || 3000`.
- Verified: direct boot on 3000 → `GET /leaderboard` 200 + original startup
  logs preserved; `PORT=3100` boot → 200; vitest import → no port bound.

### 5.2 `src/core/database.js` — `initializeDatabase(dbPath)`

Accepts an optional path (`":memory:"` or a temp file for tests); defaults to
the repo-root `leaderboard.db`, so production behavior is unchanged. Tests
never touch the working-tree database.

### 5.3 `src/core/constants.js` — shared particle-protocol module (M35)

Single source of truth for the values previously duplicated as magic numbers
in `src/main.js` and `src/physics/physics.worker.js`:

| Export | Value | Consumers |
|---|---|---|
| `PARTICLE_STRIDE` | 6 | main.js (read offsets), worker (write offsets, aliased `STRIDE`) |
| `INACTIVE_X_THRESHOLD` | 99998 | main.js skip-check, worker `isActive()` |
| `INACTIVE_SENTINEL` | 99999 | worker deactivation writes |
| `MAX_PARTICLES` | 500000 | main.js allocations/caps, worker init fallback |

Both files now import from the module (worker uses
`PARTICLE_STRIDE as STRIDE` to keep its 15 internal call sites untouched).
Zero `99998`/`99999`/`|| 500000`/`= 6` magic numbers remain in either file
(grep-verified). `tests/unit/constants.test.js` locks the historical values
so a refactor cannot silently change the wire format.

**Coordination note:** this wiring was initially deferred because the
FIX-DEADLOCK-C5-A11 agent held an active lease on `src/main.js` +
`src/physics/physics.worker.js` (lock-contention rule). They completed and
released the lease, confirmed via board that they had not touched any
STRIDE/sentinel/MAX_PARTICLES code, and authorized the wiring — targets were
re-verified post-completion before editing. No conflicts.

## 6. Tests written (10 assertions, all green)

- **`tests/unit/constants.test.js`** (3 tests): particle layout = 6
  components; sentinel > threshold; historical values locked (99998/99999/
  500000).
- **`tests/integration/api.smoke.test.js`** (7 tests): factory boots without
  binding a port; helmet header present; fresh `:memory:` DB → `GET
  /leaderboard` 200 `[]`; valid POST → 201 + numeric id + rank 1; GET
  reflects the inserted row; XSS-style name → 400 + `errors[]` (C1 guard);
  `?limit=-5` clamped (S-H5 full-dump guard).

Rate-limit headroom is deliberate: the suite issues 2 POSTs (limit 5/min)
and ~5 GETs (limit 100/15min) per run. The full T3 suite will need a
rate-limit bypass hook (e.g. a `createApp` option or test-only env flag) —
noted, not implemented (out of scope).

## 7. Verification evidence

| Check | Result | Log |
|---|---|---|
| `npm run test:run` | 2 files, **10/10 passed** | `work/scratch/test_run.log` |
| `npm run test:coverage` | 10/10 passed; report generated (server.js 47.6% stmts, validation.js 75.7%, database.js 60% — smoke-level baseline) | `work/scratch/coverage_run.log` |
| `npm run lint` | **0 errors**, 22 warnings (exact pre-existing baseline: 21 no-console + 1 consistent-return) | `work/scratch/lint_test_infra.log` |
| `prettier --check` (all touched files) | clean | — |
| `npm run build` (vite) | exit 0, 685 ms — worker's new constants import bundles correctly (chunk-size warning pre-existing) | `work/scratch/vite_build_test_infra.log` |
| `node --check` ×5 | clean (server.js, main.js, worker, constants.js, database.js) | — |
| Direct server boot | port 3000 → 200; `PORT=3100` → 200; startup logs preserved | — |
| Import side-effect freedom | proven by vitest run (no port conflict, no DB init logs) | — |

## 8. What this unlocks / next steps

1. **T1 (next):** core unit tests for `log.js`, `database.js` (in-memory, no
   refactor needed), `profiler.js` — first real CI gate via `npm run test:run`.
2. **T3:** full API integration suite over `createApp` — add a rate-limit
   test bypass hook first (see §6).
3. **CI:** add a `ci` job running lint → `test:run` → build; make deploy
   `needs: ci` (report I1/§2.2e — separate infra ticket).
4. **Lint scope:** `npm run lint` currently covers `src/` only; when the test
   suite grows, extend the lint script to `tests/` and add
   `eslint-plugin-vitest` (report §2.2a recommendation).
5. **T5/T6:** Playwright (`e2e/`) and jsdom UI tests (`tests/unit/ui/` with
   the docblock) land in their respective phases — the config already
   supports both.

---

*End of setup doc. All changes uncommitted on `main`, consistent with prior
agents' workflow.*
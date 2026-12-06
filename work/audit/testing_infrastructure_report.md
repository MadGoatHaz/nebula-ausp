# Nebula AUSP — Testing & Infrastructure Assessment

- **Auditor:** QA Infrastructure & Testing Architect (general agent)
- **Date:** 2026-12-06
- **Scope:** Test-surface inventory (`server.js`, `src/**`), test/lint/type tooling absence, CI/CD (`.github/workflows/deploy.yml`), dev workflow (npm scripts, env config, database management), prior audit context.
- **Method:** Full-workspace file/config search (root + `nebula-ausp-fresh/`), package.json/vite.config inspection, route/protocol/export mapping via grep, cross-reference against `work/audit/code_quality_report.md` and `work/audit/github_health_report.md`.
- **Companion files:** `work/audit/code_quality_report.md` (defect findings cited below as C/H/M/L IDs), `work/audit/anomalies.md`, `work/audit/github_health_report.md` (§11 CI review, §12 Dependabot).

---

# PART 1 — TESTING GAP ANALYSIS

## 1.1 Current state: ZERO tests, confirmed exhaustively

Every probe came back empty. There is no test infrastructure of any kind:

| Probe | Result |
|---|---|
| `*.test.*` / `*.spec.*` files (root, excluding node_modules) | **0 files** |
| `*.test.*` / `*.spec.*` files (`nebula-ausp-fresh/`) | **0 files** |
| Test directories (`test/`, `tests/`, `__tests__/`, `e2e/`, `cypress/`, `spec/`) | **0 directories** |
| Test configs (`vitest.config.*`, `jest.config.*`, `playwright.config.*`, `cypress.config.*`) | **none** |
| `package.json` scripts | No `test` script. Only: `dev`, `dev:api`, `dev:full`, `build`, `preview`, `deploy`, `server` |
| devDependencies | Only `concurrently`, `gh-pages`, `vite` — **no test runner, no coverage tool, no DOM environment, no E2E driver** |
| CI test job | None — `deploy.yml` is the only workflow; it installs, builds, and deploys with no verification step |

This matches the code-quality audit's closing observation (§5.6): *"For a project whose headline feature is measurement, having zero automated verification of the measurement code is itself a quality risk."* The audit already found **measurement-correctness defects that a basic test suite would have caught** (C2 stage-isolation no-ops, H3 max-Q search terminating at 0 particles, H4 double `Log.complete`, M13 sub-6-FPS invalidation). Testing is not a nicety here — it is the product's core guarantee.

## 1.2 Test-surface map (what exists to be tested)

| Module | LOC | Exports | Testability | Notes |
|---|---|---|---|---|
| `src/core/benchmark.js` | 510 | `State` (enum), `BenchmarkController` | **Medium** — constructor-injected `sceneElements` + callbacks are mockable; internal `calculateTrimmedMean` is not exported; timing uses real `performance.now`/intervals (needs fake timers or injected clock) | Highest-value target: the state machine (`IDLE → MAX_Q_SEARCH → GAUNTLET_GPU/CPU/COMBINED → COMPLETE`) and the scoring math are the product |
| `src/core/log.js` | 218 | `Log` class | **High** — pure logic; only `download()` touches DOM/Blob (mockable) | Session-ID consistency bug (M12) is a one-line unit test |
| `src/core/database.js` | 140 | `initializeDatabase`, `insertScore`, `getTopScores`, `getScoreById`, `getScoresByGpu`, `getScoresByCpuCores`, `getStatistics` | **High** — all functions take `db` as a parameter, so an in-memory `sqlite3` connection works with **no refactor** | 3 of 6 helpers are dead code (M2) — test-or-delete decision needed |
| `src/core/profiler.js` | 264 | `detectCapabilities(renderer)` | **Medium** — needs a mock WebGL renderer and mock `navigator.gpu`; WebGPU path (M10/A22) is only catchable with a spec-compliant mock | |
| `src/physics/physics.worker.js` | 614 | none (worker global scope) | **Low as-is** — runs in worker context; pure physics functions are entangled with `self`/buffers | **Prerequisite refactor:** extract pure functions to `src/physics/physics_core.js`; worker becomes a thin message wrapper. Then testable in Vitest's `worker_threads` environment or plain node env |
| `server.js` | 187 | none (auto-boots: `init()` + `listen` at import) | **Low as-is** — no exported app | **Prerequisite refactor:** export `createApp(db)` factory; guard `listen` behind a main-module check. Then Supertest works with zero HTTP server |
| `src/components/ui.js` | 153 | `createUI()` | **Medium** — DOM wiring; testable under jsdom with HTML fixtures; the bhMass slider remap (H7/A16) is a pure mapping function worth extracting | |
| `src/components/scene.js` | 320 | `createScene(gui)` | **Low** — heavy Three.js/WebGL; integration-level (E2E) rather than unit | C2 fix requires this module to *return* nebula meshes + passes — a testability prerequisite as much as a bug fix |
| `src/main.js` | 1558 | none (entry point) | **Low** — orchestrator; covered indirectly via E2E + extracted helpers | C5 (`resetParticlesSafely` deadlock/resolver race) lives here; extract the reset-protocol into a testable class |
| `src/leaderboard.js` | 45 | none | **Low** — page script; XSS (C1) is best caught by an E2E assertion + a pure `renderRow` extraction | |

Total application code: **~4,413 LOC** (excluding the stale `nebula-ausp-fresh/` duplicate, which should be deleted per H9 before any test investment — testing a doomed fork doubles the surface).

## 1.3 What SHOULD be tested (priority-ordered, mapped to known defects)

### Tier 1 — Unit tests for `core/` modules (highest ROI, no refactor needed for log/database)

**`src/core/log.js`:**
- Session ID: header ID === `benchmark_start` event ID (regression test for M12/A23).
- `complete(score)`: single FINAL SCORE section; verify the ignored second-arg contract or extend the signature (H4).
- Event ordering and content for each stage; `calculateTrimmedMean` edge cases — empty array, <20 samples fallback (L12), large-array safety (M25).
- `generateSessionId` format/uniqueness; `substr` → `slice` (M12).

**`src/core/database.js`** (in-memory sqlite, no refactor):
- `initializeDatabase` creates schema idempotently.
- `insertScore`: rejects `score <= 0`, non-finite, missing name; integer vs fractional drift (M33).
- `getTopScores` / gpu / cpu variants: **negative limit clamping** (regression test for H2/A21 — `?limit=-1` must not dump the table), limit >100 capped, limit default.
- `getScoreById` NaN/missing → null, not driver crash.
- `getStatistics` shape.
- Decision gate: if M2 refactor (routes use helpers) lands, these become the single source of truth; otherwise delete the dead helpers instead of testing them.

**`src/core/profiler.js`** (mock renderer):
- `detectCapabilities` with a stubbed WebGL2 renderer: expected capability shape.
- WebGPU path: mock `navigator.gpu` per spec (`requestAdapterInfo`) — this mock **fails against current code** (M10/A22), making it a living specification of the fix.
- `connection` field type consistency string→object (M11/A34).
- Browser-version regex fallbacks incl. Safari `Version/` token and modern Firefox (L9).

**`src/core/benchmark.js`** (fake timers + mocked callbacks; needs small refactors — export `calculateTrimmedMean`, extract search logic):
- State machine: every legal transition; illegal transitions rejected (e.g. start while running, `onBenchmarkStateChange` in IDLE/COMPLETE).
- **Max-Q search floor:** never re-test a known-passed count; never terminate at `maxQValue = 0`; all-fail ⇒ run marked invalid, gauntlets not executed (regression test for H3/A12).
- Invalid-run path: single terminal `log.complete`, Submit stays disabled, `finalScore` never submitted as 0 (H4/H5/A13/A27).
- `MIN_SAMPLES_PER_STAGE` behavior at low FPS — runs on slow machines must produce an explained outcome, not a dead-end 400 (M13).
- Score composition: trimmed mean, weighting, `getStatus()` timer (also asserts no innerHTML-per-frame regression, M8/A30).
- Async chain: every stage promise has a `.catch` (M24) — assert rejections surface to `onError` callback.
- Stage isolation (C2/A7/A8): after the `scene.js` return-contract fix, assert GPU stage disables exactly the post-processing passes and CPU stage hides exactly the nebula meshes (property-injection test on a fake scene object).

### Tier 2 — API integration tests (`server.js`, requires app-factory refactor)

- `GET /leaderboard`: shape, ordering, limit clamping (incl. negative), empty-table case.
- `POST /leaderboard`: valid insert + rank assignment; 400s for `score <= 0`, non-finite, wrong types, oversized/non-printable `name` (server-side half of the C1 XSS fix); fractional-score policy.
- `GET /leaderboard/stats`, `/gpu/:gpu`, `/cpu/:cores`, `/score/:id`: happy paths + NaN param → 400 not 500 (M33).
- Duplicate `/leaderboard` route (M1/A1): after deletion, assert single binding.
- Security regression: submitted `<script>` name must be stored sanitized-or-rejected and never echoed unescaped (coordinate with C1 fix; client-side assertion lives in E2E).

### Tier 3 — Worker communication tests (requires physics-core extraction)

- **Protocol handshake:** `init{maxParticles}` → `initialized{buffer}` with correct buffer byteLength (`maxParticles * STRIDE * 4`); STRIDE constant shared with main (M35 regression).
- **State-update piggyback:** `stateChanged` flag delivered on next `physics_update`; `state_updated` emitted; sentinel consumed-markers (99998/99999) agreed across files.
- **Reset protocol (C5/A11):** per-request resolver with correlation id; **timeout rejects and clears `particleResetInProgress`**; concurrent reset + benchmark state change do not cross-resolve. This is the single most important stability test in the project.
- **Worker error path (C4/A10):** injected throw inside step ⇒ `{type:'worker_error'}` posted ⇒ main surfaces error and stops loop deliberately (currently silent-freeze).
- **Physics core pure functions:** seed/respawn distribution, `consumeAndRespawn` counter (cumulative vs per-step semantics, M29/A-…), event-horizon radius vs disk radius consistency (M27/A35), quality presets `simple/complex/extreme` produce distinct parameter sets (and 'extreme' copy must match behavior, M28/A36).
- Transport-level: run the worker itself in Vitest `worker_threads` environment or via Playwright (Tier 5) — both viable; recommend extracting pure math first, then one transport smoke test.

### Tier 4 — E2E tests for the benchmark flow (Playwright)

- **Happy path:** load page → WebGL context acquired (SwiftShader in CI) → start benchmark (with a test hook to shrink stage durations, e.g. `?benchFast=1` or an injected config) → all stages complete → final score rendered → Submit enabled → POST succeeds → row appears on `leaderboard.html`.
- **Invalid-run UX:** force a low-FPS condition (or stub the sampler) → run marked invalid → Submit disabled with explanation (H5 regression).
- **Worker resilience:** kill/inject error into the physics worker mid-run → app shows an in-page error, does not silently freeze (C4 regression).
- **Leaderboard XSS (C1 regression):** seed a row with `<img src=x onerror=...>` name → assert no script execution and escaped rendering on both pages.
- **API-base config (C3 regression):** with `VITE_API_URL` pointed at a local test server, production-mode build submits to the right host, not `localhost:3000`.
- CI feasibility note: headless Chromium + SwiftShader (`--use-gl=angle --use-angle=swiftshader` / `--enable-unsafe-swiftshader` on newer Chrome) provides real WebGL; benchmark E2E is slow — run nightly or on-demand, not on every push.

### Tier 5 — UI component tests

- `createUI()` under jsdom: controls exist, defaults match HTML, event wiring fires callbacks; dead references (`spec-cpu`, `spec-gpu`, M14/A-) asserted absent after cleanup.
- **bhMass mapping (H7/A16):** extract the exponential map/inverse-map as pure functions; preset assignment writes slider *position* and refreshes the label; HTML attributes agree with JS range.
- Log panel classes: emitted `log-entry log-*` classes have matching CSS rules (L4/A25) — a stylelint or DOM-snapshot assertion.
- Modal/toast system replaces `alert()` (M23) once refactored.

## 1.4 Framework recommendations

### Unit/integration runner: **Vitest** (decisive over Jest for this stack)

| Criterion | Vitest | Jest |
|---|---|---|
| ESM support | Native — project is `"type": "module"` + Vite 7; imports resolve exactly as in the app (`three`, `src/core/*`) with **zero transform config** | ESM still requires `--experimental-vm-modules` + babel-jest; historically fragile |
| Vite integration | Shares `vite.config.js` resolution, aliases, plugins — the app and tests see identical module graphs | Separate resolver; drift risk |
| Worker testing | Native `worker_threads` environment — directly useful for `physics.worker.js` | No equivalent |
| DOM environment | Built-in `jsdom`/`happy-dom` per-file environment | Same capability, heavier setup |
| Fake timers / mocking / snapshots | Built-in, Jest-compatible API | Built-in |
| Coverage | `@vitest/coverage-v8`, no babel instrumentation | Istanbul via babel |
| Future path | Browser Mode (experimental) for DOM tests in real Chromium | — |

Only argument for Jest would be team familiarity; for a Vite-native vanilla-ESM codebase, Vitest is the correct default. (Node's built-in `node:test` was considered: zero-dependency, but weaker mocking/DOM story for the UI and server layers — not worth the hand-rolling.)

### E2E: **Playwright Test** (over Cypress)

- **WebGL in CI is the deciding factor:** the benchmark needs a real WebGL context; Playwright's headless Chromium with SwiftShader/ANGLE is a proven path. Cypress has no first-class WebGL-in-CI story.
- **Real cross-browser:** WebKit (Safari) matters here — the UA parser is already Safari-broken (L9), and benchmark scores must be comparable across browsers. Cypress's WebKit is experimental Chromium-family only.
- Trace viewer + video + `--headed` debugging for flaky timing-sensitive benchmark runs; native sharding/parallelism and CI matrix (chromium/firefox/webkit).
- Playwright Test pairs cleanly with the Vitest project (same repo layout, `e2e/` directory, one `npm run test:e2e`).

### API testing: **Supertest** (+ the app-factory refactor)

- Standard for Express; drives the exported `app` without binding a port. Express 5.1 is compatible.
- Alternative worth noting: Node 20+ global `fetch` against an ephemeral `app.listen(0)` server — zero extra dependency, slightly more boilerplate. Supertest recommended for assertion ergonomics and ecosystem maturity.
- Prerequisite (non-negotiable): refactor `server.js` to export `createApp(dbPath)` and move `init()`/`listen()` behind an entry-point guard. Without this, the API is untestable by import.

### Supporting tools

- `@vitest/coverage-v8` — coverage reporting; set thresholds **per-directory** (`src/core/**` ≥ 70% initially), not repo-wide (`main.js`/`scene.js` are Three.js-heavy and better covered at E2E level).
- `jsdom` (or `happy-dom` for speed) — UI unit environment.
- `sqlite3` `:memory:` — database tests need no new dependency (`sqlite` package already depends on it; `database.js` takes `db` as a parameter).
- Test hooks for benchmark duration: a config module (or `import.meta.env` flag) allowing stage durations to be reduced in test builds — currently durations are hardcoded constants (`benchmark.js:22` etc.).

## 1.5 Testing strategy — phases

**Phase T0 — Testability prerequisites (before any test is written; ~1 day)**
1. Delete or archive `nebula-ausp-fresh/` (H9) — never test a fork.
2. `server.js`: export `createApp(db)`; guard `listen` (enabler for Tier 2).
3. Extract `calculateTrimmedMean` + max-Q search logic from `benchmark.js` into testable pure functions.
4. Extract physics pure functions from `physics.worker.js` → `src/physics/physics_core.js`.
5. Create `src/core/constants.js` (STRIDE, sentinels, thresholds, API base — M35) so tests can assert cross-file agreement.
6. Install: `vitest`, `@vitest/coverage-v8`, `jsdom`, `supertest`, `@playwright/test`. Add scripts: `test`, `test:unit`, `test:api`, `test:e2e`, `test:coverage`. Add `vitest.config.js` (node env default; jsdom per-file for UI; worker_threads for worker tests).

**Phase T1 — Core unit tests (~1–2 days): `log.js`, `database.js`, `profiler.js`**
Highest testability, locks in known defects (M12, H2, M25, M10, M11, L9, M33). ~35–40 tests. First CI gate: `npm run test:unit` blocks merge/deploy.

**Phase T2 — Benchmark core (~2–3 days): state machine, search floor, scoring, invalid-run paths**
Regression suite for C2 (post-fix), H3, H4, H5, M13, M24, M8. ~20 tests with fake timers. This is the product's headline guarantee.

**Phase T3 — API integration (~1–2 days): Supertest over `createApp`**
All routes, validation matrix, limit clamping, XSS-input rejection, NaN params. ~20 tests. Gate: deploy blocked on API suite.

**Phase T4 — Worker & communication (~2–3 days): physics core + protocol**
Reset-protocol timeout/race (C5), worker error path (C4), handshake/sentinels, physics-core math. ~15–20 tests. Stability-critical.

**Phase T5 — E2E (~3–5 days): Playwright**
Benchmark happy path with fast-mode hook, invalid-run UX, worker-crash resilience, leaderboard XSS, API-base config. 8–12 flows. Cadence: nightly + pre-release, not per-push (WebGL boot + multi-stage benchmark is minutes-scale).

**Phase T6 — UI components (~1–2 days, interleaved):** `createUI` wiring, bhMass mapping, dead-reference cleanup assertions, log-class CSS.

**Coverage targets:** `src/core/**` ≥ 70% line coverage by end of T4; `server.js` 100% route coverage by end of T3; repo-wide % is explicitly *not* a goal. Estimated total: **~90 unit/integration tests + ~10 E2E flows**, roughly 2–3 focused weeks across all phases, with a useful CI gate live after T1 (~1 week).

---

# PART 2 — INFRASTRUCTURE GAP ANALYSIS

## 2.1 Current CI/CD review (`.github/workflows/deploy.yml`, 55 lines)

Existing pipeline: push→`main` or manual dispatch → checkout → setup-node 20 (npm cache) → `npm install` (3× retry loop) → `npm run build` → configure/upload/deploy Pages. Permissions correctly minimized (`contents: read`, `pages: write`, `id-token: write`); concurrency group `pages` with `cancel-in-progress: false`.

**Defects and gaps (cross-referenced with `github_health_report.md` §11):**

1. **Real bug — retry loop masks total failure (lines 40–43):** `for i in 1 2 3; do npm install && break || sleep 10; done` exits 0 (the final `sleep`) even when all three installs failed. The build step then fails with a misleading "vite: not found" error. Fix: `exit 1` after the loop, or drop the loop.
2. **`npm install` instead of `npm ci`** despite a committed `package-lock.json` — CI does not enforce lockfile-faithful, reproducible installs; dependency drift can ship silently.
3. **No verification stage of any kind:** no lint, no typecheck, no test, no build-artifact smoke check. Regressions deploy straight to the live demo. (This is the CI mirror of the zero-test finding in Part 1.)
4. **No `timeout-minutes`** on the job (default 360 min) — minor hardening.
5. **Actions pinned to major tags only** (`@v4`/`@v5`/`@v3`), `sha_pinning_required: false` — acceptable, SHA pinning would harden supply chain.
6. **Node 20 in CI vs Node 26 locally:** Node 20 reached EOL in April 2026; local dev runs v26.14.0. No `engines` field or `.nvmrc` exists, so local/CI/runtime drift is unmanaged — and `sqlite3` native prebuilds lag newest Node majors, making the drift a real breakage vector.
7. **Second, competing deploy path:** `package.json` `deploy` script (`npm version minor --no-git-tag-version && vite build && gh-pages -d dist && git push --follow-tags`) bumps version without committing/tagging, so `--follow-tags` pushes nothing; CI never runs it (H10). Two deploy mechanisms, neither coherent.
8. **Badge staleness:** README build badge targets a workflow with 0 visible runs (retention-expired, per health report §8) — cosmetic, but signals dormancy to visitors.
9. **No API deployment:** CI deploys static only; `server.js` + SQLite have no hosting target (H10) — an infrastructure *decision* gap, not just a missing pipeline.

## 2.2 Missing infrastructure (itemized)

### a) Linting & formatting — ABSENT
No `eslint.config.*`/`.eslintrc*`, no `.prettierrc*`, no stylelint. Evidence of the cost: formatting inconsistency already shipped (L15 stray indentation), dead-code surface so large it took a full audit to map (H6, M4, M5, M15, M16, A28), and lint-class bugs (unused vars, private-API use `mainGui._hidden` M22/A33, fire-and-forget promises M24) that ESLint catches in seconds.

**Recommendation:** ESLint flat config (`eslint.config.js`) — `@eslint/js` recommended + `eslint-plugin-vitest` (for the future test files) + a few targeted rules (`no-floating-promises` equivalents via typescript-eslint rules if JSDoc types exist, `no-console` off but warn). Prettier via `eslint-config-prettier` to normalize the whole tree in one commit (do this *before* `nebula-ausp-fresh/` deletion churn settles, or after — pick one order and stick to it). Add `npm run lint` + `lint:fix`.

### b) Type checking — ABSENT (and a migration decision, not just a tool install)
No TypeScript, no `jsconfig.json`, no `checkJs`. The audit found type-drift bugs that a typed boundary would prevent: `connection` string→object (M11/A34), fractional scores in an INTEGER column (M33), unvalidated `system.*` shapes (M33), stride/sentinel constant duplication (M35).

**Recommendation (pragmatic, staged):**
- **Now:** `jsconfig.json` with `checkJs: true`, `strict: true` scoped to `src/core/**` and `server.js` (the measurement-critical, DOM-free layers); `tsc --noEmit` as a CI gate. JSDoc annotations on exported function signatures only.
- **Later (optional, only if the project resumes active development):** full TS migration of `core/` + `server.js` first; `main.js`/`scene.js` (Three.js-heavy, ~1,900 LOC) last or never. A full migration now is high-cost/low-margin for a dormant solo project — the JSDoc gate captures ~80% of the value at ~10% of the cost.

### c) Pre-commit hooks — ABSENT
No `.husky/`, no `lint-staged`, no commitlint. Repo commit history is already conventional-style (`chore:`, `docs:`, `feat(...)`) — the convention exists without enforcement.

**Recommendation:** `husky` + `lint-staged` (ESLint --fix + Prettier on staged `*.{js,json,css,html}`); `commitlint` with `@commitlint/config-conventional` to formalize the existing style. Keep hooks fast (<5s: staged-files only). Add a `prepare` script so `npm install` wires hooks automatically.

### d) Dependency update automation — ABSENT
No `.github/dependabot.yml`, no `renovate.json`; **Dependabot alerts are disabled at the repo level** (health report §12: API 403). With `npm install` (not `ci`) in CI and a dormant repo, vulnerability exposure is unmonitored. `sqlite3` (native module) and `three` (fast-moving) are the two dependencies most in need of advisory coverage.

**Recommendation:** Enable Dependabot alerts + secret scanning in repo settings (owner action); add `.github/dependabot.yml` — weekly PRs for `npm` and `github-actions` ecosystems, grouped minor/patch updates to limit solo-maintainer PR noise.

### e) Code quality gates in CI — ABSENT
`deploy.yml` has no gate: whatever is on `main` becomes the live site. No branch protection (health report §7: zero PRs ever, all work lands directly on `main`).

**Recommendation:** Add a `ci` job (or separate `ci.yml`) running `lint` → `typecheck` → `test:unit` → `test:api` → `build`; make `deploy` `needs: ci`. Once tests exist (Part 1), enable branch protection on `main` with those checks required. For a solo project, direct-push-to-main can remain *within* the protection ruleset only if checks run post-hoc — recommended instead: short-lived branches + required checks, given the project's measurement-critical nature.

## 2.3 Development workflow review

### Local development setup
- **Documented path:** README + `npm run dev` (Vite only — leaderboard API dead unless `dev:api` also runs) / `npm run dev:full` (concurrently: Vite + `node server.js`). This works but is undocumented-as-required: the default `dev` script silently produces a broken leaderboard feature (fetches `http://localhost:3000`, C3/A9).
- **Gaps:** No `engines` field, no `.nvmrc` (local Node 26 vs CI Node 20 — §2.1 item 6). No documented first-run database bootstrap (schema auto-creates on `init()`, but a fresh clone has no `leaderboard.db` and no seed data — acceptable, but undocumented). `npm run dev:full` requires `concurrently` (present) but the failure mode when the API port is occupied is unhandled.

### Environment configuration
- **Hardcoded everything:** API base `http://localhost:3000` in two client files (C3/A9); `PORT` not configurable server-side (M33); `DEBUG_LEADERBOARD` flag triplicated across `main.js`, `server.js`, `leaderboard.js` (M35); Vite `base: '/nebula-ausp/'` hardcoded — repo rename silently breaks the build (M32).
- **No `.env` support at all:** no `.env*` files, no `import.meta.env` usage, no `.env.example`.
- **Recommendation:** `VITE_API_URL` (client, via `import.meta.env`, defaulting to `http://localhost:3000` in dev and the production host in prod builds); `PORT` (server, `process.env.PORT || 3000`); one `src/core/config.js` (or the constants module from T0) for shared flags; `.env.example` documenting all of it; derive Vite `base` from an env var or accept the hardcode deliberately.

### Database management
- **Current state:** single SQLite file `leaderboard.db` at repo root, correctly gitignored (health report confirms untracked); schema via `CREATE TABLE IF NOT EXISTS` only — **no migrations, no versioning, no seed/reset scripts, no backup story**. `leaderboard.db` (28 KB, Nov 2025) sits in the working tree of a fresh clone as a stray untracked artifact.
- **Risks:** any schema change (e.g. adding a `validated_name` column for the C1 fix, or an `invalid_run` flag for H5) has no migration path — old databases will silently mismatch. `sqlite3` native-module prebuilds must match the Node version (§2.1 item 6).
- **Recommendation:** `data/migrations/` with numbered SQL files + a tiny runner (or `npm run db:migrate`); `db:reset` and `db:seed` scripts; keep the dev DB path configurable (`DB_PATH` env) so tests can target `:memory:`/temp files without touching the working-tree copy; document backup/export (`sqlite3 .backup` or the existing `getStatistics`).

## 2.4 Infrastructure improvements — phases

**Phase I0 — CI correctness quick wins (< 1 day, no dependencies on Part 1)**
1. Fix the retry-loop bug (`exit 1` after exhaustion) or replace with `npm ci` alone.
2. Switch CI to `npm ci` (lockfile exists).
3. Add `engines` (`"node": ">=22"`) + `.nvmrc` (22 LTS); bump CI to Node 22 (20 is EOL).
4. Add `timeout-minutes: 15` to the deploy job.
5. Enable Dependabot alerts + add `.github/dependabot.yml` (weekly, npm + github-actions, grouped).
6. Delete or archive `nebula-ausp-fresh/` (H9) — it doubles every infra surface (its own package.json, its own stale deps) and misrepresents the project version.

**Phase I1 — Quality gates (< 1–2 days)**
1. ESLint flat config + Prettier; one-tree format commit; `npm run lint`.
2. `jsconfig.json` + `checkJs`/`strict` on `src/core/**` + `server.js`; `npm run typecheck` (`tsc --noEmit`).
3. New `ci.yml` (or jobs in `deploy.yml`): lint → typecheck → (tests once Part 1 lands) → build; `deploy` job `needs: ci`.
4. husky + lint-staged + commitlint; `prepare` script.
5. Branch protection on `main` with required checks (after the test suites exist).

**Phase I2 — Configuration & developer experience (2–4 days)**
1. `VITE_API_URL` / `PORT` / `DB_PATH` env wiring + `.env.example` + shared config module (M35/C3 enabler).
2. Server robustness basics alongside config: `helmet`, request logging, graceful shutdown (`db.close()`), `process.env.PORT` (M33 — these are infra, not app logic).
3. Database: migrations directory + `db:migrate`/`db:reset`/`db:seed` scripts; document fresh-clone bootstrap.
4. Fix the `deploy` script incoherence (H10): single release path — either remove the npm script and let CI own deploys, or make it bump→commit→tag→push atomically.

**Phase I3 — Release & metadata hygiene (1–2 days)**
1. Coherent versioning: `npm version` with commit+tag in one step, or `release-please`; cut an actual GitHub Release for v0.9.21-alpha (health report §1: none exist).
2. Repo metadata: set `homepageUrl`, topics, normalize LICENSE so GitHub detects GPL-3.0, fix or drop the stale build badge.
3. `git rm -r --cached dist/` + fix the tracked-ignores (A31/M31) once the fresh copy is gone.

**Phase I4 — Architecture decision: API hosting (blocking for the leaderboard feature)**
The static-only CI cannot host `server.js` + SQLite (H10). Decide: (a) host the API (Fly.io/Railway/Render free tiers; add a deploy step + `VITE_API_URL` prod value), or (b) explicitly retire/disable the leaderboard in the static build (feature-flag the submit UI). This decision gates C3's production fix, Tier 2 API tests' meaningfulness, and the whole leaderboard security posture (C1/H1/H2). **Recommend deciding before Phase T3/T5 investment**, since E2E leaderboard flows depend on a reachable API.

---

# PART 3 — Consolidated verdict & priority order

| Area | Verdict |
|---|---|
| Test coverage | **ZERO** — no files, no runner, no config, no CI gate (exhaustively verified) |
| Test framework | Vitest (unit/integration) + Supertest (API) + Playwright (E2E) — all fit a Vite-native ESM stack |
| Testability seams | 3 required refactors before tests: server app-factory, benchmark pure-function extraction, physics-core extraction |
| Lint/format | **ABSENT** — ESLint flat config + Prettier recommended |
| Type checking | **ABSENT** — JSDoc + `checkJs` gate on core layers now; full TS migration optional/later |
| Pre-commit hooks | **ABSENT** — husky + lint-staged + commitlint recommended |
| Dependency automation | **ABSENT** — alerts disabled, no dependabot config; fix in Phase I0 |
| CI quality gates | **ABSENT** + 1 real bug (retry-loop masks failure) + `npm install` vs `ci` + Node 20 EOL drift |
| Env configuration | **ABSENT** — hardcoded API base/PORT, triplicated debug flags, no `.env` |
| Database management | Schema-only, no migrations/seed/reset; native-module/Node-version risk |
| API hosting | **No decision** — static CI cannot host the API (H10); blocks leaderboard feature viability |

**Recommended global order** (merges testing and infrastructure sequences):
**I0** (CI correctness, ~1 day) → **T0** (testability refactors, ~1 day) → **I1** (lint/type/CI gates, ~1–2 days) → **T1** (core unit tests, ~1–2 days — first real gate) → **I2** (config/DX, ~2–4 days) → **T2+T3** (benchmark + API tests, ~3–5 days) → **I4 decision** → **T4** (worker, ~2–3 days) → **T5** (E2E, ~3–5 days) → **I3 + T6** (release hygiene + UI tests, tail).

The two findings that most justify this investment: the project's headline feature (benchmarking) has **zero verification of its measurement code** while carrying three confirmed CRITICAL correctness defects, and the leaderboard feature is **architecturally undeployable** (static CI, no API host) while carrying a confirmed stored-XSS vector. Fix the pipeline bug and make the hosting decision first; build the Vitest/Supertest/Playwright pyramid immediately after the T0 refactors.

---

*End of report. No application source files were modified; this is a read-only assessment. Defect IDs (C/H/M/L, A-n) reference `work/audit/code_quality_report.md` and `work/audit/anomalies.md`.*
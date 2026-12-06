# Linting & Formatting Setup — ESLint 10 + Prettier 3

**Date:** 2026-12-06
**Agent:** general (Code Quality Tooling Agent)
**Task ID:** LINT-01 (Phase 2 of work/audit/testing_infrastructure_report.md)
**Branch:** main (changes uncommitted in working tree, consistent with prior agents)

## 1. Installed dependencies (devDependencies)

| Package | Version | Role |
|---|---|---|
| `eslint` | 10.16.0 | Linter (flat config only in v10; `.eslintrc.*` is not supported) |
| `@eslint/js` | 10.0.1 | `js.configs.recommended` baseline |
| `eslint-config-prettier` | 10.1.9 | Disables ESLint rules that conflict with Prettier |
| `eslint-plugin-prettier` | 5.5.7 | Runs Prettier as an ESLint rule (`prettier/prettier`, fixable) |
| `prettier` | 3.10.2 | Formatter |
| `globals` | (latest) | Browser / Node / Worker global definitions for flat config |

## 2. Configuration files

### `eslint.config.js` (flat config, ESM — project is `"type": "module"`)

Config blocks, in order (later blocks override earlier):

1. **Global ignores:** `dist/`, `node_modules/`, `nebula-ausp-fresh/` (stale
   duplicate scaffold pending deletion per audit), `work/`, `public/`, `*.db`.
2. **`js.configs.recommended`** — baseline for all JS.
3. **Browser block** (`src/**/*.js`): `sourceType: "module"`,
   `ecmaVersion: "latest"`, `globals.browser`, plus the requested rules:
   - `no-unused-vars`: **error** (`_`-prefix allowed for args/vars/caught errors)
   - `no-unreachable`: **error**
   - `consistent-return`: **warn**
   - `no-console`: **warn**, allows `console.warn` / `console.error`
     (debug `console.log` is flagged for prod cleanup, per task spec)
   - `no-empty`: **error** (empty blocks incl. catch are rejected)
   - `prefer-promise-reject-errors`: **error**
   - plus `no-fallthrough`, `no-duplicate-case`, `no-self-assign`,
     `no-useless-assignment` as **error**
4. **Worker block** (`src/physics/**/*.js`): `globals.worker`
   (`self`, `postMessage`, `onmessage`, …) — no `window`/`document`.
5. **Node block** (`server.js`, `vite.config.js`, `*.config.js`):
   `globals.node` (incl. `__dirname`, `process`); `no-console` **off**
   (server stdout logging is intentional).
6. **Prettier integration:** `plugins.prettier` + `prettier/prettier: "warn"`
   so `lint:fix` also repairs formatting.
7. **`eslint-config-prettier` last** — disables conflicting style rules.

### `.prettierrc` (JSON)

```json
{
  "semi": true,
  "singleQuote": false,
  "tabWidth": 2,
  "trailingComma": "es5",
  "printWidth": 100
}
```

Exactly the five options required by the task. Double quotes, 2-space
indent, semicolons, ES5 trailing commas, 100-col width.

### `.prettierignore`

`dist/`, `node_modules/`, `nebula-ausp-fresh/`, `work/`, `leaderboard.db`,
`package-lock.json`, `public/`.

## 3. package.json scripts (added verbatim per task spec)

```json
"lint": "eslint src/",
"lint:fix": "eslint src/ --fix",
"format": "prettier --write src/",
"format:check": "prettier --check src/"
```

Note: the scripts intentionally cover `src/` only (per spec). The config also
covers `server.js` and `vite.config.js` (node block); they were cleaned in the
same pass via direct `npx eslint … --fix` / `npx prettier --write …` and are
now warning-free. To lint them ad hoc: `npx eslint server.js vite.config.js`.

## 4. Cleanup performed (baseline → final)

| Stage | Result | Log |
|---|---|---|
| Baseline `npm run lint` | **3420 problems (39 errors, 3381 warnings)** | `work/scratch/lint_baseline.log` |
| After manual error fixes + `lint:fix` | 23 problems (1 error, 22 warnings) | `work/scratch/lint_fix_run.log` |
| After final disable-comment repair | — | — |
| Final `npm run lint` | **0 errors, 22 warnings — exit 0** | `work/scratch/lint_final.log` |
| `npm run format:check` | All files conform | — |
| `npm run build` (vite) | exit 0, built in ~700 ms | `work/scratch/build_after_lint.log` |
| `node --check` on all edited files | clean | — |

The 22 remaining warnings are intentional-by-design:
- 21× `no-console` — debug `console.log` calls across `src/` (warn-level per
  task spec; strip or route through `src/core/log.js` before production).
- 1× `consistent-return` — `benchmark.js setParticleCount` queue chaining
  (see disable note below).

All 39 baseline **errors** were resolved: 38 fixed in code, 1
(`no-unsafe-finally` in `benchmark.js`) annotated with a justified
`eslint-disable-next-line` (restructure deferred — see §5).

Code-level fixes are itemized in `work/audit/fixes_applied.md` (§ LINT-01).

## 5. Known deviations / follow-ups

1. **`benchmark.js` `no-unsafe-finally` (return-in-finally queue chaining):**
   deliberately NOT restructured. The return-in-finally chains queued particle
   resets; changing control flow would alter exception semantics in the
   `resetParticlesSafely` area (concurrent deadlock-fix work, see DEV_LOG).
   Marked with `eslint-disable-next-line no-unsafe-finally` + prose rationale.
   **Follow-up:** restructure together with the reset-flow ticket.
2. **`main.js initializeParticles`:** dead function (no call sites) kept with
   `eslint-disable-next-line no-unused-vars` + note, because it sits in the
   reset-flow area another agent may wire up. **Follow-up:** delete or wire up.
3. **`validation.js` `no-control-regex`:** justified disable — the sanitizer
   must intentionally match control characters (`\u0000-\u001F`, `\u007F-\u009F`).
4. **ESLint disable-comment gotcha:** a `-- description` suffix on
   `eslint-disable-next-line` did not survive the `eslint --fix` + Prettier
   pass reliably; use a plain directive with separate prose comments.
5. **Suggested CI gate (Phase 3, not done here):**
   `npm run lint && npm run format:check` as a required check; consider
   `husky` + `lint-staged` per testing_infrastructure_report.md I-plan.

## 6. Usage

```bash
npm run lint          # check src/ (0-error gate; warnings informational)
npm run lint:fix      # auto-fix (incl. Prettier formatting via plugin)
npm run format        # prettier --write src/ (also formats style.css)
npm run format:check  # CI-friendly formatting gate
```
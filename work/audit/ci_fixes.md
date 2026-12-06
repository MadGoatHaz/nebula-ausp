# CI/CD Fixes — Dependabot Enablement + Workflow Repair

**Date:** 2026-12-06
**Agent:** general (CI/CD Infrastructure Agent)
**Task ID:** CI-FIX-01
**Audit references:** `work/audit/github_health_report.md` §11 (workflow bugs), §12 (Dependabot gaps),
`work/audit/security_audit.md` (27 npm-audit vulns — now superseded by live Dependabot data, §4 below),
`work/audit/testing_infrastructure_report.md` I1/§2.2e (CI gate prerequisite — now wired)
**Branch:** main (changes left **uncommitted** in working tree, per team convention)

---

## 1. Files changed / created

| File | Action |
|---|---|
| `.github/dependabot.yml` | **created** — version-update automation |
| `.github/workflows/deploy.yml` | **rewritten** — 6 fixes (see §3) |
| `work/audit/ci_fixes.md` | created (this file) |
| `work/audit/fixes_applied.md` | appended (CI-FIX-01 section) |
| Repo settings (via GitHub API, no file) | Dependabot alerts + security updates **enabled** (see §4) |

---

## 2. `.github/dependabot.yml` (new)

- **`version: 2`**, two ecosystems:
  - **npm** (`directory: "/"` — root `package.json` + `package-lock.json`):
    weekly schedule (Monday 09:00 UTC), `open-pull-requests-limit: 10`,
    commit-message prefix `deps` / `deps-dev` with scope.
    **Grouping:** all `minor` + `patch` updates bundled into one PR
    (`groups.npm-minor-and-patch`); majors and security updates stay
    individual (Dependabot prioritizes security fixes regardless of grouping).
    Chosen over "security updates only" so routine drift is also caught —
    the repo had zero update automation and the lockfile is already stale.
  - **github-actions** (`directory: "/"`): weekly, same slot. Keeps the new
    SHA pins in `deploy.yml` current (supply-chain hygiene); recommended by
    github_health_report §12.
- Activation note: merging this file to `main` auto-enables Dependabot
  **version updates**. No API call is needed for that part.

---

## 3. `.github/workflows/deploy.yml` (rewritten)

All six task requirements addressed, plus the audit's §11 findings:

### 3.1 Retry-loop bug FIXED (audit §11.1)

Old code (lines 40–43):
```bash
for i in 1 2 3; do
  npm install && break || sleep 10
done
```
If all 3 attempts failed, the loop's last command was `sleep 10` (**exit 0**),
so the step reported **success** and the build failed later with a misleading
"vite: not found"-class error. New code: each attempt `if npm ci; then exit 0; fi`
else warn + sleep; after the loop, **`echo "::error::..." && exit 1`**. Exhausted
retries now fail the step with the real cause and a GitHub annotation.

### 3.2 `npm install` → `npm ci` (audit §12)

Both jobs use `npm ci` (lockfile-faithful, reproducible; fails loudly if
`package-lock.json` is out of sync with `package.json`). `cache: 'npm'` retained
(valid — lockfile exists).

### 3.3 NEW `ci` job — lint/format/test gate before deploy (audit §11.2)

`deploy` now has `needs: ci`. The `ci` job runs, in order:
`npm ci` → `npm run lint` → `npm run format:check` → `npm run test:run`.
Any failure blocks the Pages deploy. This closes the testing_infrastructure
report's I1 ticket ("CI gate wiring"), which TEST-INFRA-T0-T1 explicitly
left unwired.

### 3.4 `timeout-minutes` added (audit §11.3)

15 minutes on both jobs (was: GitHub default 360). Install + lint + test and
install + build + deploy both finish in ~2–4 min on ubuntu-latest; 15 is
generous headroom.

### 3.5 Node 20 → 26 (audit context: Node 20 EOL 2026-04)

`env.NODE_VERSION: "26"` (setup-node resolves to latest 26.x), used by both
jobs. Matches the local dev environment (**verified: `node --version` =
v26.14.0**, and `require('sqlite3')` loads cleanly on it — see risk §6.2).

### 3.6 SHA pinning for all actions (audit §11.4)

Every `uses:` now pins a full commit SHA (latest patch of the **previous
major** — no behavior changes smuggled in; version tag kept as a trailing
comment). SHAs resolved live from the GitHub API on 2026-12-06 (tag → commit,
annotated tags peeled):

| Action | Pin | Version |
|---|---|---|
| `actions/checkout` | `11d5960a326750d5838078e36cf38b85af677262` | v4.4.0 (2026-07-20) |
| `actions/setup-node` | `49933ea5288caeca8642d1e84afbd3f7d6820020` | v4.4.0 (2025-04-14) |
| `actions/configure-pages` | `983d7736d9b0ae728b81ab479565c72886d7745b` | v5.0.0 (2024-03-30) |
| `actions/upload-pages-artifact` | `56afc609e74202658d3ffba0e8f6dda462b719fa` | v3.0.1 (2024-02-07) |
| `actions/deploy-pages` | `d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e` | v4.0.5 (2024-03-18) |

Newer majors exist (checkout v7, setup-node v7, configure-pages v6,
upload-pages-artifact v5, deploy-pages v5) — major upgrades are a separate,
testable change; the github-actions Dependabot entry will propose them.

Unchanged (audit §11 deemed them correct): workflow `name` (README badge
references it), trigger config, `permissions` block, `concurrency` group.

---

## 4. Dependabot alerts + security updates: ENABLED via API

**Requirement 3 satisfied — no manual settings visit needed.** Probe history
(all via `gh api`, auth: MadGoatHaz, ADMIN):

| # | Probe | Result |
|---|---|---|
| 1 | `GET repos/.../dependabot/alerts` | **403** "Dependabot alerts are disabled for this repository." (confirms audit §9/§12) |
| 2 | `GET repos/.../security-advisories` (task-suggested) | 200 `[]` — endpoint exists but is a *listing* endpoint, not a toggle |
| 3 | `PATCH repos/... -f security_updates_enabled=true` | 200 but **no-op** — field ignored (`updated_at` unchanged; not a valid repo field) |
| 4 | GraphQL introspection of all mutations | only `dismissRepositoryVulnerabilityAlert` exists — no enable mutation |
| 5 | `PATCH repos/... -F 'security_and_analysis[dependabot_security_updates][status]=enabled'` | **200 — SUCCESS**; verified by independent GET: `security_and_analysis.dependabot_security_updates.status = "enabled"` |
| 6 | `GET repos/.../dependabot/alerts` (re-test) | **200** — alerts now live; GitHub immediately began scanning the lockfiles |

**Exact command used:**
```bash
gh api -X PATCH repos/MadGoatHaz/nebula-ausp \
  -F 'security_and_analysis[dependabot_security_updates][status]=enabled'
```
Enabling `dependabot_security_updates` through the repo API **also activates
Dependabot alerts** (there is no separate alerts toggle in the API surface —
empirically verified: the 403 flipped to 200 with data).

### 4.1 Alerts surfaced immediately (live data, 2026-12-06 ~22:37 UTC)

The first scan pass generated **10 alerts**; after full lockfile traversal the
API reports **105 numbered alerts** (≥100 confirmed via pagination). Severity
breakdown of the confirmed set: **3 critical / 52 high / 38 medium / 7 low**
(+ a few `auto_dismissed`, e.g. patched-dev nanoid/picomatch entries).

- Worst offenders (runtime scope): `proxy-addr` 2.0.7 **CRITICAL**
  (CVE-2026-90711), `tar` 6.2.1 (3× CRITICAL/HIGH cluster, ~15 CVEs),
  `shell-quote` 1.8.3 CRITICAL (dev), `body-parser`, `qs`, `ip-address`,
  `brace-expansion`, `minimatch`, `path-to-regexp`, `tar-fs`, `glob`.
- Dev-scope: `vite` (7.0.6 + a stale 6.3.5), `rollup` 4.43.0, `postcss`,
  `nanoid`, `source-map-js`, `picomatch`.
- This **confirms and supersedes** security_audit.md's "27 npm-audit vulns"
  estimate with authoritative GHSA data. Remediation is **out of CI-FIX-01
  scope** — hand off to the security remediation ticket; Dependabot security
  updates (now enabled) will auto-open fix PRs, and the new `dependabot.yml`
  adds routine version-update PRs on top.
- **Manifest split:** 80 of 100 sampled alerts are root `package-lock.json`;
  **20 come from `nebula-ausp-fresh/package-lock.json`** — a stale nested copy
  of the project (tracked in git, last touched Sep 19). It duplicates every
  finding at old versions. Recommend deleting the nested copy (cleanup
  ticket); until then it will keep generating duplicate alerts.

---

## 5. Verification

1. **actionlint v1.7.12** (downloaded from rhysd/actionlint releases):
   `actionlint .github/workflows/deploy.yml` → **exit 0, zero findings**;
   repo-wide scan → exit 0. Validates YAML, expressions, `needs` graph,
   runner labels, and `run` step shells.
2. **dependabot.yml YAML parse** (js-yaml via npx) → valid; structure
   asserted: `version: 2`, ecosystems `npm` + `github-actions`, schedule
   `weekly/monday`, group `npm-minor-and-patch` (minor+patch), limit 10.
3. **Local gate runs** (the exact commands the new `ci` job executes):
   - `npm run lint` → **exit 0** (0 errors, 22 warnings = pre-existing
     by-design baseline from LINT-01) — log: `work/scratch/ci_fix_gates.log`
   - `npm run format:check` → **exit 0** ("All matched files use Prettier
     code style!")
   - `npm run test:run` → **exit 1 — 3 failures, all in the sibling agent's
     in-flight tests** (TEST-T1-UNIT lease: `tests/unit/database.test.js` ×1
     "getScoreById / getScoresByGpu / getScoresByCpuCores filter and rank
     correctly"; `tests/unit/profiler.test.js` ×2 "detects WebAssembly
     support…", "without WebGPU, falls back to WebGL…"). 37/40 passed; the 2
     original suites (constants, api.smoke) pass. **Not a CI-fix regression**
     — those files are mid-development by another worker. Re-run this gate
     after TEST-T1-UNIT completes; if still red, it belongs to that ticket.
   - Log: `work/scratch/ci_fix_test_run.log`
4. Node 26 compatibility spot-check: `node --version` = v26.14.0;
   `require('sqlite3')` loads on it (native binding present) — same platform
   (linux x64) as the CI runner.

---

## 6. Risks / follow-ups

1. **Test gate is currently red** (3 sibling-agent WIP failures, §5.3). The
   workflow is only activated when these changes are committed + pushed to
   `main`; coordinate the push with TEST-T1-UNIT completion so the first CI
   run isn't born red.
2. **sqlite3 on Node 26 in CI:** works locally on v26.14.0 (prebuilt or
   locally built binding present). `npm ci` on ubuntu-latest will fetch the
   lockfile's sqlite3 prebuild or compile via node-gyp (build tools exist on
   the runner). Low risk, but it is the one dependency not exercised by a
   real CI run yet — first push will confirm.
3. **105 Dependabot alerts need remediation** (§4.1) — separate security
   ticket; security-update PRs will start arriving automatically.
4. **`nebula-ausp-fresh/` stale nested copy** generates 20 duplicate alerts —
   deletion recommended (cleanup ticket), out of CI scope.
5. **Actions major-version upgrades** (checkout v7, setup-node v7, etc.)
   deferred; Dependabot github-actions ecosystem will propose them.
6. Changes are **uncommitted** on `main`, consistent with all prior agents;
   commit/push per team review process.
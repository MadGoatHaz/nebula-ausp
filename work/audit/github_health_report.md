# GitHub Repository Health Report — nebula-ausp

- **Audit date:** 2026-12-06
- **Analyst:** GitHub Repository Analyst (general agent)
- **Repository:** https://github.com/MadGoatHaz/nebula-ausp
- **gh auth:** active, `viewerPermission: ADMIN`

---

## 1. Repository metadata (`gh repo view` / JSON)

| Field | Value |
|---|---|
| Name | `nebula-ausp` (owner `MadGoatHaz`) |
| Description | A next-generation, browser-based benchmarking suite for the modern web. |
| URL | https://github.com/MadGoatHaz/nebula-ausp |
| Visibility | PUBLIC |
| Archived | false |
| Disabled | field not supported by installed gh version; repo is fully accessible and admin-operable (effectively enabled) |
| Fork | false (independent repo, 0 forks) |
| Default branch | `main` |
| Issues / Wiki | both enabled |
| Homepage | **empty** (README links the live demo, but no GitHub homepage URL set) |
| Topics | **none set** |
| Stars / Watchers | 1 star / 0 watchers |
| Languages | JavaScript 220,039 B; CSS 16,884 B; HTML 5,269 B |
| License detected by GitHub | **"Other"** — local `LICENSE` file is verbatim GPL-3.0 text; GitHub's detection failing to match suggests the file was modified (e.g., appended notes). README/commit `8a5443e` states intent is GPL-3.0. |
| Disk usage | 5,223 KB (~5.1 MB) — includes tracked `dist/` screenshot assets (commits `3184a3f`, `c281e1a`) |
| Created | 2025-06-11T16:15:45Z |
| Last push | **2025-11-09T22:57:34Z (~13 months ago — repo is dormant)** |
| Last metadata update | 2025-11-21T04:39:58Z |
| GitHub Releases | **none** (`latestRelease: null`) despite commit `b843645 chore: release v0.9.21-alpha` — versioning exists only in commit messages/tags-free flow |

## 2. Recent commit history (`git log --oneline -20`)

HEAD = `3184a3f chore: track updated dist screenshot asset` (2025-11-09). Recent activity is docs/asset churn plus a v0.9.21-alpha release commit, milestone "Particle Rendering Fix & Database Integration" (`84cf412`), deploy-workflow retry logic (`18437ad`), and earlier benchmark/architecture fixes. No commits in the last ~13 months.

## 3. Branches (`git branch -a`)

- `* main` (default, checked out) — in sync with `origin/main`
- `+ gh-pages` — local tracking branch; remote `origin/gh-pages`
- `remotes/origin/HEAD -> origin/main`

No stale feature branches; clean two-branch layout (source + Pages artifact).

## 4. Working tree state (`git status`)

`On branch main — up to date with 'origin/main' — nothing to commit, working tree clean.`
Local HEAD `3184a3f97ac20f720be7cdcbd4443e8c46204763` == remote `main` tip. No drift.

## 5. Remotes (`git remote -v`)

Single remote `origin` → `https://github.com/MadGoatHaz/nebula-ausp.git` (fetch+push, HTTPS). No extra remotes, no mirror configured.

## 6. Open issues (`gh issue list --limit 20`)

**Zero open issues** (exit 0, empty output). Also zero closed issues ever (`--state all` empty). Expected for a solo project; no backlog hygiene problem.

## 7. Open PRs (`gh pr list --limit 20`)

**Zero open PRs** (exit 0, empty). Zero closed PRs ever (`--state all` empty) — all work lands directly on `main`; no PR review gate in the workflow.

## 8. GitHub Actions runs (`gh run list --limit 10`)

**0 visible runs** (`gh api .../actions/runs` → `total_count: 0`), despite an active workflow and a working Pages deploy.

**Analysis — this is retention expiry, not a broken pipeline:**
- Deployment records (`/deployments`) prove the workflow ran as recently as **2025-11-09T22:57:36Z** for sha `3184a3f` (current main HEAD), plus `c281e1a`, `cb2afdc`, `b843645` (Nov 8) and `84cf412` (Jul 31).
- GitHub's default run-retention auto-deletes run history (~90 days); last activity was ~13 months ago, so all run records have aged out. Deployment records persist.
- Actions itself is enabled: `{"enabled":true,"allowed_actions":"all","sha_pinning_required":false}`; 0 self-hosted runners (normal for Pages deploys).
- Workflow object exists and is `active` (id 168207538, created 2025-06-12).
- **Live site check:** `https://madgoathaz.github.io/nebula-ausp/` → **HTTP 200**. Pages status `built`, `build_type: workflow`, source branch `gh-pages`, HTTPS enforced.

**Consequence:** the README "Build Status" badge (`.../actions/workflows/deploy.yml/badge.svg`) renders against zero visible runs and shows a stale/neutral state — cosmetic but misleading.

## 9. Security alerts (secret scanning)

`gh api repos/MadGoatHaz/nebula-ausp/secret-scanning/alerts` → `[]` — **no secret-scanning alerts**. (Public repos get secret scanning by default.)

**Dependabot alerts are DISABLED** on this repository (API returns HTTP 403 "Dependabot alerts are disabled"). See §12.

## 10. Repository settings (JSON snapshot)

Covered in §1. Highlights: PUBLIC, unarchived, issues+wiki enabled, ADMIN access for the owner, no topics, no homepage URL, license detected as "Other" despite GPL-3.0 file, no releases, ~13 months dormant, disk usage modest (~5.1 MB) but inflated by committed `dist/` assets.

## 11. CI/CD workflow review — `.github/workflows/deploy.yml` (55 lines)

**Structure:** push→`main` + `workflow_dispatch`; minimal permissions (`contents: read`, `pages: write`, `id-token: write` — correct GitHub Pages hardening); concurrency group `pages`, `cancel-in-progress: false`; single `deploy` job on `ubuntu-latest` with `environment: github-pages`; steps: checkout@v4 → setup-node@v4 (node 20, npm cache) → npm install w/ retry → `npm run build` → configure-pages@v5 → upload-pages-artifact@v3 (`./dist`) → deploy-pages@v4. `package-lock.json` exists, so `cache: 'npm'` is valid.

**Findings:**

1. **BUG — retry loop masks total failure (lines 40–43):**
   ```yaml
   for i in 1 2 3; do
     npm install && break || sleep 10
   done
   ```
   If `npm install` fails all 3 attempts, the loop's exit status is that of the final `sleep 10` (**0**), so the *Install dependencies* step reports **success** despite zero successful installs. The build step then fails with a misleading "vite: not found"-class error instead of the real install failure. Fix: append `exit 1` after the loop (or restructure as `npm install || { sleep 10; npm install; } ...` with explicit final failure).
2. **No pre-deploy validation:** workflow builds and deploys straight from source — no lint/test job anywhere in the repo (deploy.yml is the only workflow). Regressions ship directly to the live demo.
3. **No `timeout-minutes`** on the job (default 360 min) — minor hardening suggestion.
4. **Actions pinned only to major tags** (`@v4`, `@v5`, `@v3`), and `sha_pinning_required: false` — acceptable, but SHA pinning would harden supply chain.
5. **Badge path mismatch (cosmetic):** README badge targets `workflows/deploy.yml/badge.svg`; the registered badge URL uses the workflow *name* (`Deploy%20static%20content%20to%20Pages`). Path-based badges generally resolve, but with 0 visible runs the badge is stale regardless (§8).
6. **Mixed deploy mechanics (observation):** latest `gh-pages` tip commit (`9fe75d2 chore: deploy v0.9.21-alpha to GitHub Pages`, 2025-11-08) was authored by the human account `ghazlett`, not `github-actions[bot]`, while Nov-9 deployments for main shas came from the workflow. Historically manual Pages pushes and Actions deploys have coexisted; the Actions path is the one currently wired to Pages (`build_type: workflow`).

## 12. Dependabot configuration & status

- **No `.github/dependabot.yml`** and no `renovate.json` — **no dependency-update automation**.
- **Dependabot alerts: DISABLED** at the repo level (API 403). Vulnerability advisories for dependencies are therefore not surfaced.
- Combined with zero CI test coverage, dependency drift and known-vuln exposure are unmonitored. `npm install` (not `npm ci`) is used in the workflow, so lockfile integrity is not enforced in CI either.

---

## Summary verdict

| Area | Status |
|---|---|
| Source/remote sync | HEALTHY — clean tree, main == origin, single HTTPS remote |
| Branch hygiene | HEALTHY — main + gh-pages only |
| Issues/PRs | NEUTRAL — zero open, zero ever (solo project) |
| CI/CD pipeline | FUNCTIONAL BUT DORMANT — last deploy 2025-11-09, live site HTTP 200; run history expired by retention; badge stale |
| Workflow correctness | **1 REAL BUG** (retry loop masks failure) + no test/lint gate |
| Security | GAPS — Dependabot alerts disabled, no dependabot config, no SHA pinning; secret scanning clean (0 alerts) |
| Metadata | MINOR GAPS — license detected "Other" vs GPL-3.0 intent, no topics, no homepage URL, no GitHub Releases, dist assets committed |
| Activity | DORMANT — no commits in ~13 months (last push 2025-11-09) |

### Recommended actions (priority order)
1. Fix the npm-install retry loop in `deploy.yml` (add explicit `exit 1` after exhausted retries).
2. Enable Dependabot alerts + add `.github/dependabot.yml` (weekly, npm + github-actions ecosystems).
3. Switch workflow to `npm ci` for lockfile-faithful, reproducible installs.
4. Add a minimal test/lint job before deploy (repo currently has none).
5. Restore/replace the README build badge (or drop it while dormant); consider setting `homepageUrl` and repo topics.
6. Normalize the LICENSE file so GitHub detects GPL-3.0 (compare against canonical text); optionally cut a real GitHub Release for v0.9.21-alpha.
7. Consider `git rm -r --cached dist/` (keep built artifacts out of source control) to slim disk usage.

*Report generated from live `gh`/`git`/`curl` probes on 2026-12-06. No repository files were modified.*
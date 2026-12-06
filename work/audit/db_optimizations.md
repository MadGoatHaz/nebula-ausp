# Database & API Performance Optimizations — DB-OPT-01

**Date:** 2026-12-06
**Agent:** general (Database Optimization Agent)
**Audit reference:** `work/audit/performance_audit.md` — findings **P-M10** (no WAL),
**P-M11** (uncached stats scan), **P-H7** / **P-L4** (ROW_NUMBER over full table),
**P-M17** (no caching / ETag / compression). Also closes **P-M12** (duplicated
inline SQL) as a side effect and fixes latent finding **TEST-T1-F1** (getScoreById
rank always 1).
**Files changed:** `src/core/database.js`, `server.js`, `package.json`
(new dep `compression@^1.8.2`), `tests/unit/database.test.js`,
`tests/integration/api.caching.test.js` (new).

---

## 1. P-M10 — WAL mode + `synchronous=NORMAL`

**Where:** `src/core/database.js` → `initializeDatabase()`.

**Before:** the SQLite connection used the default rollback journal (`delete`),
which blocks readers while a write is in flight and fsyncs aggressively.

**After:** on every `open()`, two PRAGMAs are applied (idempotent):

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
```

- **WAL** lets readers proceed during writes — the core concurrency win for a
  leaderboard with simultaneous submits + reads.
- **`synchronous = NORMAL`** is the recommended WAL pairing: durable across app
  crashes, only the last transaction is lost on OS/power loss — the right
  trade-off for non-financial leaderboard data.
- `journal_mode` is persistent (survives reopen); `synchronous` is per-connection
  (re-applied each open).

**Evidence:** unit test asserts `journal_mode = 'wal'` + `synchronous = 1` on a
file-backed DB; in-memory DBs correctly stay `'memory'` (WAL is a no-op there,
harmless for the `:memory:` test suite). Live boot produced `-wal` (94 KB) and
`-shm` (32 KB) sidecar files — those exist only under WAL mode.

---

## 2. P-M11 — statistics cache (TTL + insert invalidation)

**Where:** `src/core/database.js` → `getStatistics()`, `insertScore()`, plus new
`readStatsCache` / `writeStatsCache` / `invalidateStatsCache` helpers.

**Before:** every `GET /leaderboard/stats` ran 6 aggregates over the whole table
(`COUNT(*)`, `AVG`, `MAX`, `MIN`, `COUNT(DISTINCT gpu)`, `COUNT(DISTINCT os)`) —
the two `COUNT(DISTINCT …)` defeat index-only scans. Uncached + unauthenticated =
an easy hammer target.

**After:** an in-memory cache memoizes the result **on the db connection object**
(`db.__statsCache = { stats, ts }`):

- **TTL = 30 s** (`STATS_CACHE_TTL_MS`) — a backstop for any write path that
  bypasses `insertScore`.
- **Invalidation on insert** — `insertScore()` calls `invalidateStatsCache(db)`,
  so the next `getStatistics` recomputes. This is the primary freshness mechanism;
  the TTL only guards edge cases.
- **Per-connection storage** — the cache lives on the `db` object, so isolated
  `:memory:` test databases never observe each other's stats (no cross-test bleed).
- `invalidateStatsCache(db)` is **exported** so callers/tests can drop it explicitly.

**Evidence:** unit tests cover cache hit (same object reference on back-to-back
calls), invalidation-on-insert (new object + updated aggregates), the exported
`invalidateStatsCache`, TTL expiry (entry aged past 30 s is recomputed), and
per-connection isolation.

---

## 3. P-H7 / P-L4 — COUNT-based rank replaces ROW_NUMBER()

**Where:** `src/core/database.js` (all read helpers + new `getRankForScore`,
`RANK_SQL`) and `server.js` (POST rank lookup).

**Before:** every query computed `ROW_NUMBER() OVER (ORDER BY score DESC)` across
the **entire** `scores` table before `LIMIT` — O(n log n) per read, and the POST
handler re-ran a second ROW_NUMBER query on **every insert** purely to report the
new row's rank (O(n log n) per submission, doubling write-path round-trips).

**After:** rank is derived with `COUNT(*) + 1 WHERE score > ?`, which is **O(log n)**
thanks to the existing `idx_scores_score` index (SQLite counts the "greater than"
range directly instead of materializing a window).

- **`getRankForScore(db, score)`** (exported): standalone `COUNT(*)+1` rank for a
  single score. Guards non-finite input → returns `1` (never `NaN`). Used by the
  POST handler and `getScoreById`.
- **`RANK_SQL`** fragment: a **correlated subquery**
  `(SELECT COUNT(*) + 1 FROM scores WHERE score > s.score) AS rank` injected into
  the list queries (`getTopScores`, `getScoresByGpu`, `getScoresByCpuCores`). One
  round-trip, O(N log n) for the top-N page, aliased as `rank` so the **response
  shape is unchanged** for API consumers.
- **Tie semantics:** COUNT-based ranking gives standard **competition ranking** —
  tied rows share a rank and the next rank skips (two rows at rank 1 → next is 3).
  This is more correct than ROW_NUMBER's arbitrary distinct ranks for ties.

**Bonus — TEST-T1-F1 fixed:** `getScoreById` previously used ROW_NUMBER *after*
the `WHERE id = ?` filter, so `rank` was **always 1** regardless of the row's true
global rank (latent bug; the helper was unused by routes). It now fetches the row
first and computes the true global rank via `getRankForScore`. The
`tests/unit/database.test.js` assertion was inverted from `rank === 1` to
`rank === 3` (row scoring 100 of 100/200/300), per the finding's own recipe.

**Evidence:** unit tests cover sequential ranks on distinct scores, tie sharing +
rank skipping, `getRankForScore` boundaries (highest → 1, below-all → n+1, null/
undefined → 1), and the `getScoreById` true-rank regression guard.

---

## 4. Indexes (already present — verified + documented)

**Where:** `src/core/database.js` → `initializeDatabase()`.

The four indexes required by the task **already existed** (audit P-I4 confirmed):

| Index | Column | Serves |
|-------|--------|--------|
| `idx_scores_score` | `score DESC` | **rank queries** — makes `COUNT(*)+1 WHERE score > ?` O(log n) (P-H7) |
| `idx_scores_gpu` | `gpu` | `/leaderboard/gpu/:gpu` filter |
| `idx_scores_cpu` | `cpuCores` | `/leaderboard/cpu/:cores` filter |
| `idx_scores_date` | `date DESC` | date-ordered reads |

No new indexes were needed; the comment block was expanded to document that
`idx_scores_score` is what makes the COUNT-based rank cheap. All remain
idempotent (`CREATE INDEX IF NOT EXISTS`).

---

## 5. P-M17 — compression + Cache-Control + ETag

**Where:** `server.js` → new `compression()` middleware, `sendJson()` helper,
`CACHE_MAX_AGE_SECONDS`; new dep `compression@^1.8.2`.

**Before:** no gzip/brotli, no `Cache-Control`, no `ETag`, no conditional-request
handling. Every GET re-queried SQLite and re-transferred a fresh JSON body.

**After:**

- **`compression()`** applied globally (right after `helmet()`) — gzip/brotli on
  every response (including error bodies). Adds `Vary: Accept-Encoding`. JSON is
  highly compressible; this cuts transfer size substantially.
- **`sendJson(req, res, body, maxAgeSeconds)`** centralizes the caching policy:
  - `Cache-Control: public, max-age=30, stale-while-revalidate=60` on cacheable
    reads (`GET /leaderboard`, `/stats`, `/gpu/:gpu`, `/cpu/:cores`, `/score/:id`).
    The 30 s TTL bounds staleness; inserts invalidate the server-side stats cache.
  - A **strong ETag** (SHA-1 of the JSON body) on every cacheable response.
  - **`If-None-Match` → 304** (empty body) when the client's copy still matches.
  - `maxAgeSeconds = 0` ⇒ `Cache-Control: no-store`.
- **POST `/leaderboard`** is a mutation: `Cache-Control: no-store`, status 201,
  no `sendJson` ETag path (ETag/304 are GET-only). Express may still attach its
  automatic *weak* ETag — irrelevant under `no-store`.

**P-M12 side effect:** the four inline-SQL route handlers (`/gpu/:gpu`,
`/cpu/:cores`, `/score/:id`, POST rank) were replaced with calls to the shared
`database.js` helpers (`getScoresByGpu`, `getScoresByCpuCores`, `getScoreById`,
`getRankForScore`), eliminating the duplicated SQL that let optimizations drift
between copies. Routes are now thin wrappers over one source of truth.

**Evidence:** integration suite (`tests/integration/api.caching.test.js`) covers
Cache-Control + ETag on reads, 304 on matching `If-None-Match`, 200 on mismatch,
`no-store` on POST, gzip compression of a >1 kB body (with transparent
inflation round-trip), and no compression under `Accept-Encoding: identity`.
Live curl smoke confirmed all headers + WAL sidecar files + a real 304.

---

## Verification summary

- **Unit:** `tests/unit/database.test.js` — 21 tests pass (10 pre-existing +
  11 new optimization tests). Log: `work/scratch/db_unit_test.log`.
- **Integration:** `tests/integration/api.caching.test.js` (7 new) +
  `tests/integration/api.smoke.test.js` (7 pre-existing) pass. Combined run of
  the three DB/API files: **35/35 pass**. Log: `work/scratch/my_tests.log`.
- **Gates:** `npm run lint` → 0 errors / 22 baseline warnings (unchanged);
  `npm run format:check` → clean. `node --check` clean on `server.js` +
  `src/core/database.js`.
- **Live HTTP:** temp-DB boot on :3199 — WAL `-wal`/`-shm` sidecars created,
  `Cache-Control`/`ETag`/`Vary` headers present, POST `no-store` + rank, 304
  conditional. Log: `work/scratch/live_smoke_result.log`.
- **Functional probe:** `work/scratch/db_opt_smoke.log` — WAL/synchronous, ranks,
  tie sharing, F1 fix, cache hit/invalidation, in-memory no-op.

## Notes / remaining risk

1. **Stats cache is per-process.** Horizontal scaling would need a shared store
   (e.g. Redis); fine for the current single-instance deployment (same caveat as
   the existing `express-rate-limit` in-memory store).
2. **Cache-Control `max-age=30`** means a client may see up to 30 s stale
   leaderboard/stats data after an insert. Acceptable for a benchmark leaderboard;
   lower the TTL or add push invalidation if fresher data is required.
3. **ETag is computed per request** (SHA-1 of the serialized body). Negligible at
   the ≤100-row cap; revisit only if response sizes grow.
4. **WAL + `synchronous=NORMAL`** trades a small power-loss durability window for
   throughput — appropriate for this data class. `FULL` synchronous can be
   re-enabled if stricter durability is ever required.
5. The two unrelated suite failures observed during this task
   (`profiler.test.js` TEST-T1-F2, `validation.test.js` TEST-T1-F3) belong to a
   concurrent agent's lease (BUGFIX-T1) on files outside DB-OPT-01's scope; they
   are **not** caused by these changes.
6. Changes are **uncommitted** on `main`, consistent with prior agents' workflow.
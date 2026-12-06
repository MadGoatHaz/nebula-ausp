import sqlite3 from "sqlite3";
import { open } from "sqlite";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// PERF (audit P-M11): in-memory statistics cache with a TTL.
// getStatistics runs 6 aggregates (two COUNT(DISTINCT …)) over the whole
// table — expensive and, unauthenticated, an easy hammer target. The stats
// only change on insert, so we memoize the result on the db connection object
// (per-database, so isolated ":memory:" test DBs never share cache state) and
// invalidate it inside insertScore. A TTL is a backstop for any write path
// that bypasses insertScore.
const STATS_CACHE_TTL_MS = 30_000;

/**
 * Read the cached statistics for a db connection, if present and fresh.
 * @param {object} db sqlite connection
 * @returns {object|null} cached stats or null when missing/expired
 */
function readStatsCache(db) {
  const entry = db.__statsCache;
  if (!entry) return null;
  if (Date.now() - entry.ts > STATS_CACHE_TTL_MS) return null; // expired
  return entry.stats;
}

/**
 * Store statistics in the per-db cache.
 * @param {object} db sqlite connection
 * @param {object} stats computed aggregates
 */
function writeStatsCache(db, stats) {
  db.__statsCache = { stats, ts: Date.now() };
}

/**
 * Invalidate the cached statistics for a db connection (called on every
 * insert so the next getStatistics recomputes).
 * @param {object} db sqlite connection
 */
export function invalidateStatsCache(db) {
  delete db.__statsCache;
}

// Initialize database
// @param {string} [dbPath] Optional SQLite file path. Pass ":memory:" for an
// isolated in-memory database (used by the Vitest/Supertest suite) or a temp
// file for integration tests. Defaults to the repo-root leaderboard.db —
// identical behavior to the pre-test-infra server (audit T0-2 enabler).
export async function initializeDatabase(dbPath) {
  const filename = dbPath || path.join(__dirname, "..", "..", "leaderboard.db");

  const db = await open({
    filename,
    driver: sqlite3.Database,
  });

  // PERF (audit P-M10): enable Write-Ahead Logging + relaxed synchronous mode.
  // WAL lets readers proceed while a write is in flight (the default rollback
  // journal blocks readers during writes), materially improving concurrent
  // submit/read throughput. synchronous=NORMAL is the recommended WAL pairing:
  // durable across app crashes, only loses the last transaction on OS/power
  // loss — the right trade for a leaderboard. These PRAGMAs are persistent
  // (journal_mode) / per-connection (synchronous); re-running them on every
  // open is idempotent and cheap. NOTE: WAL is a no-op for ":memory:"
  // databases (journal_mode stays 'memory') — harmless, tests unaffected.
  await db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
    `);

  // Create scores table
  await db.exec(`
        CREATE TABLE IF NOT EXISTS scores (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            score INTEGER NOT NULL,
            gpu TEXT,
            cpuCores INTEGER,
            os TEXT,
            browser TEXT,
            browserVersion TEXT,
            memory INTEGER,
            screenResolution TEXT,
            architecture TEXT,
            date TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);

  // Create indexes for better performance.
  // PERF (audit P-H7): idx_scores_score (score DESC) is what makes the
  // COUNT(*)+1 WHERE score > ? rank lookup O(log n) instead of a full-table
  // scan — the index lets SQLite count the "greater than" range directly.
  // idx_scores_gpu serves the /leaderboard/gpu/:gpu filter; idx_scores_cpu
  // serves /leaderboard/cpu/:cores; idx_scores_date serves date-ordered reads.
  // All are idempotent (IF NOT EXISTS) and already present on existing DBs.
  await db.exec(`
        CREATE INDEX IF NOT EXISTS idx_scores_score ON scores(score DESC);
        CREATE INDEX IF NOT EXISTS idx_scores_date ON scores(date DESC);
        CREATE INDEX IF NOT EXISTS idx_scores_gpu ON scores(gpu);
        CREATE INDEX IF NOT EXISTS idx_scores_cpu ON scores(cpuCores);
    `);

  return db;
}

// Insert a new score
export async function insertScore(db, scoreData) {
  const { name, score, system, date } = scoreData;

  const result = await db.run(
    `INSERT INTO scores (
            name, score, gpu, cpuCores, os, browser, browserVersion, 
            memory, screenResolution, architecture, date
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      name,
      score,
      system.gpu || null,
      system.cpuCores || null,
      system.os || null,
      system.browser || null,
      system.browserVersion || null,
      system.memory || null,
      system.screenResolution || null,
      system.architecture || null,
      date,
    ]
  );

  // PERF (audit P-M11): the stats aggregates changed — drop the cache so the
  // next getStatistics recomputes instead of serving a stale snapshot.
  invalidateStatsCache(db);

  return result.lastID;
}

// PERF (audit P-H7 / P-L4): rank a score with COUNT(*)+1 instead of a
// ROW_NUMBER() window function. ROW_NUMBER() OVER (ORDER BY score DESC)
// materializes ranks across the entire table (O(n log n)); with the
// idx_scores_score index, counting the "score > ?" range is O(log n) and
// avoids the window function entirely. Ties share the same rank (standard
// competition ranking: two rows at rank 1, next is rank 3).
//
// Returns 1 for a missing/invalid score so callers never emit NaN.
export async function getRankForScore(db, score) {
  if (!Number.isFinite(score)) return 1;
  const row = await db.get(`SELECT COUNT(*) AS n FROM scores WHERE score > ?`, [score]);
  return (row?.n ?? 0) + 1;
}

// PERF (audit P-H7): the SQL fragment that replaces
// `ROW_NUMBER() OVER (ORDER BY score DESC)` in list queries. It is a
// correlated subquery — for each returned row it counts the rows with a
// strictly greater score (O(log n) via idx_scores_score) and adds 1, yielding
// the same global competition rank without materializing a window over the
// whole table. Ties correctly share a rank. Aliased as `rank` so the response
// shape is unchanged for API consumers.
const RANK_SQL = `(SELECT COUNT(*) + 1 FROM scores WHERE score > s.score) AS rank`;

// Get top scores
// PERF (audit P-H7): rank via the correlated COUNT subquery (RANK_SQL) instead
// of ROW_NUMBER() OVER the full table. Single indexed range scan + LIMIT.
export async function getTopScores(db, limit = 10) {
  const scores = await db.all(
    `
        SELECT s.*, ${RANK_SQL}
        FROM scores s
        ORDER BY s.score DESC
        LIMIT ?
    `,
    [limit]
  );

  return scores;
}

// Get score by ID
// PERF + correctness (audit P-H7, finding TEST-T1-F1): the old
// ROW_NUMBER() OVER (ORDER BY score DESC) was evaluated AFTER the WHERE
// filter, so `rank` was always 1 regardless of the row's true global rank.
// Now the row is fetched first and its real global rank is computed with the
// O(log n) COUNT-based getRankForScore. Returns undefined when not found.
export async function getScoreById(db, id) {
  const score = await db.get(`SELECT * FROM scores WHERE id = ?`, [id]);
  if (!score) return undefined;

  return { ...score, rank: await getRankForScore(db, score.score) };
}

// Get scores by GPU
// PERF (audit P-H7): COUNT-based global rank (RANK_SQL) instead of ROW_NUMBER;
// the gpu filter is served by idx_scores_gpu.
export async function getScoresByGpu(db, gpu, limit = 10) {
  const scores = await db.all(
    `
        SELECT s.*, ${RANK_SQL}
        FROM scores s
        WHERE s.gpu = ?
        ORDER BY s.score DESC
        LIMIT ?
    `,
    [gpu, limit]
  );

  return scores;
}

// Get scores by CPU cores
// PERF (audit P-H7): COUNT-based global rank (RANK_SQL) instead of ROW_NUMBER;
// the cpuCores filter is served by idx_scores_cpu.
export async function getScoresByCpuCores(db, cpuCores, limit = 10) {
  const scores = await db.all(
    `
        SELECT s.*, ${RANK_SQL}
        FROM scores s
        WHERE s.cpuCores = ?
        ORDER BY s.score DESC
        LIMIT ?
    `,
    [cpuCores, limit]
  );

  return scores;
}

// Get statistics
// PERF (audit P-M11): memoized with a TTL (see readStatsCache/writeStatsCache
// above) and invalidated on every insertScore, so the 6-aggregate full-table
// scan runs at most once per TTL window / per write burst instead of on every
// request. The cache is stored on the db connection, so isolated test
// databases never observe each other's stats.
export async function getStatistics(db) {
  const cached = readStatsCache(db);
  if (cached) return cached;

  const stats = await db.get(`
        SELECT 
            COUNT(*) as totalScores,
            AVG(score) as averageScore,
            MAX(score) as highestScore,
            MIN(score) as lowestScore,
            COUNT(DISTINCT gpu) as uniqueGpus,
            COUNT(DISTINCT os) as uniqueOses
        FROM scores
    `);

  writeStatsCache(db, stats);
  return stats;
}

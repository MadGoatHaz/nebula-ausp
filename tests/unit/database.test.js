import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";
import {
  initializeDatabase,
  insertScore,
  getTopScores,
  getScoreById,
  getScoresByGpu,
  getScoresByCpuCores,
  getStatistics,
  getRankForScore,
  invalidateStatsCache,
} from "../../src/core/database.js";

// Unit tests for the SQLite persistence layer (testing report T1). Every
// test runs against an isolated in-memory database (":memory:") — the
// working-tree leaderboard.db is never touched.
function scoreFixture(overrides = {}) {
  return {
    name: "Tester",
    score: 1000,
    date: "2026-01-01T00:00:00.000Z",
    system: {
      gpu: "Test GPU",
      cpuCores: 8,
      os: "TestOS",
      browser: "TestBrowser",
      browserVersion: "1.0",
      memory: 16,
      screenResolution: "1920x1080",
      architecture: "x64",
    },
    ...overrides,
  };
}

describe("core/database.js (in-memory SQLite)", () => {
  let db;

  beforeAll(async () => {
    db = await initializeDatabase(":memory:");
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.run("DELETE FROM scores");
  });

  it("initializeDatabase creates the scores table and its indexes", async () => {
    const tables = await db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scores'"
    );
    expect(tables).toHaveLength(1);

    const indexes = await db.all(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_scores%'"
    );
    expect(indexes.map((i) => i.name).sort()).toEqual([
      "idx_scores_cpu",
      "idx_scores_date",
      "idx_scores_gpu",
      "idx_scores_score",
    ]);
  });

  it("insertScore persists all system fields and returns the new row id", async () => {
    const id = await insertScore(db, scoreFixture({ name: "Alice", score: 5000 }));
    expect(id).toBeTypeOf("number");

    const row = await db.get("SELECT * FROM scores WHERE id = ?", [id]);
    expect(row.name).toBe("Alice");
    expect(row.score).toBe(5000);
    expect(row.gpu).toBe("Test GPU");
    expect(row.cpuCores).toBe(8);
    expect(row.os).toBe("TestOS");
    expect(row.browser).toBe("TestBrowser");
    expect(row.browserVersion).toBe("1.0");
    expect(row.memory).toBe(16);
    expect(row.screenResolution).toBe("1920x1080");
    expect(row.architecture).toBe("x64");
    expect(row.date).toBe("2026-01-01T00:00:00.000Z");
  });

  it("insertScore maps missing system fields to NULL and requires a system object", async () => {
    const id = await insertScore(db, { name: "Minimal", score: 42, system: {}, date: "2026-01-01" });
    const row = await db.get("SELECT * FROM scores WHERE id = ?", [id]);
    expect(row.name).toBe("Minimal");
    expect(row.gpu).toBeNull();
    expect(row.cpuCores).toBeNull();
    expect(row.os).toBeNull();
    expect(row.memory).toBeNull();

    // Contract documentation: insertScore dereferences `system.gpu` without
    // a guard — callers (server.js validates via validateSystem first) must
    // always pass a system object.
    await expect(
      insertScore(db, { name: "Bad", score: 1, date: "2026-01-01" })
    ).rejects.toThrow();
  });

  it("getTopScores orders by score DESC and assigns global ranks", async () => {
    await insertScore(db, scoreFixture({ name: "low", score: 100 }));
    await insertScore(db, scoreFixture({ name: "high", score: 300 }));
    await insertScore(db, scoreFixture({ name: "mid", score: 200 }));

    const top = await getTopScores(db);
    expect(top).toHaveLength(3);
    expect(top.map((r) => r.score)).toEqual([300, 200, 100]);
    expect(top.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(top.map((r) => r.name)).toEqual(["high", "mid", "low"]);
  });

  it("getTopScores defaults to a limit of 10", async () => {
    for (let i = 1; i <= 12; i++) {
      await insertScore(db, scoreFixture({ name: `p${i}`, score: i * 100 }));
    }
    const top = await getTopScores(db);
    expect(top).toHaveLength(10);
    expect(top[0].score).toBe(1200);
    expect(top[9].score).toBe(300);
  });

  it("getTopScores honors an explicit limit", async () => {
    for (let i = 1; i <= 5; i++) {
      await insertScore(db, scoreFixture({ name: `s${i}`, score: i * 10 }));
    }
    const top = await getTopScores(db, 3);
    expect(top).toHaveLength(3);
    expect(top.map((r) => r.score)).toEqual([50, 40, 30]);
    expect(top.map((r) => r.rank)).toEqual([1, 2, 3]);
  });

  it("documents SQL-level limit semantics: 0 → empty, negative → unbounded (server clampLimit is the guard)", async () => {
    // database.js applies NO clamping itself; the S-H5/H2 full-dump guard
    // lives in server.js clampLimit [1,100]. SQLite semantics: LIMIT 0 →
    // zero rows; a negative LIMIT means "no upper bound" → full table.
    for (let i = 1; i <= 3; i++) {
      await insertScore(db, scoreFixture({ name: `s${i}`, score: i * 10 }));
    }
    expect(await getTopScores(db, 0)).toHaveLength(0);
    expect(await getTopScores(db, -1)).toHaveLength(3);
  });

  it("getStatistics returns zero/null aggregates on an empty table", async () => {
    const stats = await getStatistics(db);
    expect(stats.totalScores).toBe(0);
    expect(stats.averageScore).toBeNull();
    expect(stats.highestScore).toBeNull();
    expect(stats.lowestScore).toBeNull();
    expect(stats.uniqueGpus).toBe(0);
    expect(stats.uniqueOses).toBe(0);
  });

  it("getStatistics aggregates count/avg/min/max and distinct GPUs/OSes", async () => {
    await insertScore(
      db,
      scoreFixture({ name: "a", score: 100, system: { gpu: "gpuA", os: "osX" } })
    );
    await insertScore(
      db,
      scoreFixture({ name: "b", score: 200, system: { gpu: "gpuA", os: "osY" } })
    );
    await insertScore(
      db,
      scoreFixture({ name: "c", score: 300, system: { gpu: "gpuB", os: "osX" } })
    );

    const stats = await getStatistics(db);
    expect(stats.totalScores).toBe(3);
    expect(stats.averageScore).toBe(200);
    expect(stats.highestScore).toBe(300);
    expect(stats.lowestScore).toBe(100);
    expect(stats.uniqueGpus).toBe(2);
    expect(stats.uniqueOses).toBe(2);
  });

  it("getScoreById / getScoresByGpu / getScoresByCpuCores filter and rank correctly", async () => {
    const idA = await insertScore(
      db,
      scoreFixture({ name: "a", score: 100, system: { gpu: "gpuX", cpuCores: 4 } })
    );
    await insertScore(
      db,
      scoreFixture({ name: "b", score: 200, system: { gpu: "gpuX", cpuCores: 8 } })
    );
    await insertScore(
      db,
      scoreFixture({ name: "c", score: 300, system: { gpu: "gpuY", cpuCores: 8 } })
    );

    const byId = await getScoreById(db, idA);
    expect(byId.name).toBe("a");
    // FINDING TEST-T1-F1 — FIXED (DB-OPT-01): the old ROW_NUMBER() OVER
    // (ORDER BY score DESC) was evaluated AFTER the WHERE filter, so `rank`
    // was always 1 regardless of the row's true global rank. getScoreById now
    // fetches the row and computes its real global rank via COUNT(*)+1 WHERE
    // score > ? (O(log n) on idx_scores_score). Row "a" scores 100 of
    // 100/200/300 → true rank 3.
    expect(byId.rank).toBe(3);
    expect(await getScoreById(db, 999999)).toBeUndefined();

    const gpuX = await getScoresByGpu(db, "gpuX");
    expect(gpuX).toHaveLength(2);
    expect(gpuX.map((r) => r.score)).toEqual([200, 100]);
    expect(await getScoresByGpu(db, "no-such-gpu")).toHaveLength(0);

    const cores8 = await getScoresByCpuCores(db, 8);
    expect(cores8).toHaveLength(2);
    expect(cores8.map((r) => r.name)).toEqual(["c", "b"]);
    expect(await getScoresByCpuCores(db, 999)).toHaveLength(0);
  });
});

// DB-OPT-01: tests for the database performance optimizations (audit
// P-M10 WAL, P-M11 stats cache, P-H7/P-L4 COUNT-based rank). Each block runs
// against its own isolated in-memory database so cache state never leaks
// between suites; the WAL test uses a temp file (WAL is a no-op in-memory).
describe("database.js optimizations (DB-OPT-01)", () => {
  let db;

  beforeAll(async () => {
    db = await initializeDatabase(":memory:");
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.run("DELETE FROM scores");
    invalidateStatsCache(db); // reset cache so tests are order-independent
  });

  // --- P-M10: WAL mode + synchronous=NORMAL -------------------------------

  it("enables WAL journal mode and synchronous=NORMAL on a file-backed database", async () => {
    const tmpFile = path.join(
      os.tmpdir(),
      `nebula_wal_test_${process.pid}_${Date.now()}.db`
    );
    const fileDb = await initializeDatabase(tmpFile);
    try {
      const journal = await fileDb.get("PRAGMA journal_mode");
      const sync = await fileDb.get("PRAGMA synchronous");
      expect(String(journal.journal_mode).toLowerCase()).toBe("wal");
      expect(sync.synchronous).toBe(1); // 1 === NORMAL
    } finally {
      await fileDb.close();
      // Clean up the DB plus its WAL/SHM sidecar files.
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.rmSync(tmpFile + suffix, { force: true });
      }
    }
  });

  it("leaves journal_mode 'memory' for an in-memory database (WAL is a no-op)", async () => {
    const journal = await db.get("PRAGMA journal_mode");
    expect(String(journal.journal_mode).toLowerCase()).toBe("memory");
  });

  // --- P-M11: statistics cache --------------------------------------------

  it("caches statistics and returns the same object on a cache hit", async () => {
    await insertScore(db, scoreFixture({ name: "a", score: 100 }));
    const first = await getStatistics(db);
    const second = await getStatistics(db);
    expect(second).toBe(first); // identical reference ⇒ served from cache
    expect(first.totalScores).toBe(1);
  });

  it("invalidates the statistics cache on insert so new data is reflected", async () => {
    await insertScore(db, scoreFixture({ name: "a", score: 100 }));
    const before = await getStatistics(db);
    expect(before.totalScores).toBe(1);

    await insertScore(db, scoreFixture({ name: "b", score: 200 }));
    const after = await getStatistics(db);
    expect(after).not.toBe(before); // cache dropped ⇒ recomputed
    expect(after.totalScores).toBe(2);
    expect(after.averageScore).toBe(150);
  });

  it("invalidateStatsCache() exported helper clears the cache explicitly", async () => {
    await insertScore(db, scoreFixture({ name: "a", score: 100 }));
    const first = await getStatistics(db);
    invalidateStatsCache(db);
    const second = await getStatistics(db);
    expect(second).not.toBe(first);
  });

  it("expires the statistics cache once the TTL elapses (missed-invalidation backstop)", async () => {
    await insertScore(db, scoreFixture({ name: "a", score: 100 }));
    const first = await getStatistics(db);
    expect(db.__statsCache).toBeTruthy(); // cache populated

    // Within TTL ⇒ served from cache.
    expect(await getStatistics(db)).toBe(first);

    // Age the entry past the 30s TTL by rewinding its timestamp — exercises
    // the expiry branch of readStatsCache without waiting on real time.
    db.__statsCache.ts -= 31_000;

    const expired = await getStatistics(db);
    expect(expired).not.toBe(first); // recomputed, not the cached object
    expect(expired.totalScores).toBe(1);
  });

  it("keeps the statistics cache isolated per database connection", async () => {
    const other = await initializeDatabase(":memory:");
    try {
      await insertScore(other, scoreFixture({ name: "other", score: 999 }));
      const otherStats = await getStatistics(other);
      expect(otherStats.totalScores).toBe(1);

      await insertScore(db, scoreFixture({ name: "mine", score: 50 }));
      const myStats = await getStatistics(db);
      expect(myStats.totalScores).toBe(1); // only my row, not other's
      expect(myStats).not.toBe(otherStats);
    } finally {
      await other.close();
    }
  });

  // --- P-H7 / P-L4: COUNT-based rank --------------------------------------

  it("ranks tied scores with competition ranking (shared rank, next skips)", async () => {
    await insertScore(db, scoreFixture({ name: "tie1", score: 300 }));
    await insertScore(db, scoreFixture({ name: "tie2", score: 300 }));
    await insertScore(db, scoreFixture({ name: "lower", score: 100 }));

    const top = await getTopScores(db, 5);
    // tie1 + tie2 both rank 1; lower ranks 3 (rank 2 is skipped).
    expect(top.map((r) => r.rank)).toEqual([1, 1, 3]);
  });

  it("getRankForScore returns COUNT(*)+1 and guards invalid input", async () => {
    await insertScore(db, scoreFixture({ name: "a", score: 100 }));
    await insertScore(db, scoreFixture({ name: "b", score: 200 }));
    await insertScore(db, scoreFixture({ name: "c", score: 300 }));

    expect(await getRankForScore(db, 300)).toBe(1); // highest → rank 1
    expect(await getRankForScore(db, 200)).toBe(2);
    expect(await getRankForScore(db, 100)).toBe(3);
    expect(await getRankForScore(db, 50)).toBe(4); // below all → rank n+1
    expect(await getRankForScore(db, null)).toBe(1); // invalid → 1, never NaN
    expect(await getRankForScore(db, undefined)).toBe(1);
  });

  it("getTopScores assigns sequential global ranks on distinct scores", async () => {
    await insertScore(db, scoreFixture({ name: "low", score: 100 }));
    await insertScore(db, scoreFixture({ name: "high", score: 300 }));
    await insertScore(db, scoreFixture({ name: "mid", score: 200 }));

    const top = await getTopScores(db, 3);
    expect(top.map((r) => r.score)).toEqual([300, 200, 100]);
    expect(top.map((r) => r.rank)).toEqual([1, 2, 3]);
  });

  it("getScoreById returns the true global rank (TEST-T1-F1 regression guard)", async () => {
    const idA = await insertScore(db, scoreFixture({ name: "a", score: 100 }));
    await insertScore(db, scoreFixture({ name: "b", score: 200 }));
    await insertScore(db, scoreFixture({ name: "c", score: 300 }));

    // Row "a" (score 100) is globally rank 3 — the old ROW_NUMBER-after-WHERE
    // bug always reported 1 here.
    expect((await getScoreById(db, idA)).rank).toBe(3);
    expect((await getScoreById(db, 999999))).toBeUndefined();
  });
});
import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import { rateLimit } from "express-rate-limit";
import { pathToFileURL } from "url";
import { createHash } from "crypto";
import {
  initializeDatabase,
  insertScore,
  getTopScores,
  getStatistics,
  getScoreById,
  getScoresByGpu,
  getScoresByCpuCores,
  getRankForScore,
} from "./src/core/database.js";
import { validateSubmission } from "./src/validation.js";

const DEBUG_LEADERBOARD = false;

/**
 * Build the Express leaderboard API.
 *
 * Testability factory (testing_infrastructure_report.md Phase T0 item 2):
 * the app is returned instead of being booted at import time, so Supertest
 * can drive it with `request(app)` and no real server/port is ever bound.
 * Running this file directly still boots and listens exactly as before.
 *
 * @param {string} [dbPath] SQLite file path, or ":memory:" for an isolated
 *   in-memory database (what the test suite uses). Defaults to the repo-root
 *   leaderboard.db.
 * @returns {Promise<{ app: object, db: object }>} resolves once the database
 *   is open; `db` is exposed so callers (tests) can `await db.close()`.
 */
export async function createApp(dbPath) {
  const db = await initializeDatabase(dbPath);
  const app = express();

  // SECURITY (audit S-H4): baseline security headers on every response.
  app.use(helmet());

  // PERF (audit P-M17): gzip/brotli-compress responses. Leaderboard JSON is
  // highly compressible; compression() shrinks transfer size and, paired with
  // the Cache-Control/ETag headers below, cuts both bandwidth and re-queries.
  // Applied globally so every route (including error bodies) benefits.
  app.use(compression());

  // SECURITY (audit S-H1): replace wildcard CORS with an explicit allowlist.
  // Only the production GitHub Pages origin and local development servers may
  // call this API from a browser. Requests without an Origin header (curl,
  // server-to-server clients) are still allowed.
  const ALLOWED_ORIGINS = new Set([
    "https://madgoathaz.github.io", // production (GitHub Pages)
    "http://localhost:5173", // Vite dev server
    "http://localhost:4173", // Vite preview
    "http://localhost:3000", // local API / static dev
    "http://127.0.0.1:5173",
    "http://127.0.0.1:4173",
    "http://127.0.0.1:3000",
  ]);

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true); // non-browser client: no Origin header
        if (ALLOWED_ORIGINS.has(origin.toLowerCase())) return callback(null, true);
        return callback(new Error("Not allowed by CORS"));
      },
    })
  );

  // SECURITY (audit): cap JSON body size to blunt payload-bomb / memory-DoS.
  app.use(express.json({ limit: "10kb" }));

  // SECURITY (audit S-H3): per-IP rate limiting.
  // General budget: 100 requests / 15 minutes for all /leaderboard routes.
  const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { message: "Too many requests, please try again later." },
  });

  // Stricter budget for score submissions: 5 POSTs / minute per IP.
  const submitLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 5,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { message: "Too many score submissions, please try again later." },
  });

  // Apply the general limiter to every /leaderboard* route (Express mounts the
  // middleware on the path prefix, so the stats/gpu/cpu/score sub-routes
  // inherit it automatically).
  app.use("/leaderboard", generalLimiter);

  // SECURITY (audit S-H5): clamp the `limit` query parameter to [1, 100].
  // SQLite treats a negative LIMIT as "no limit", so an unclamped negative
  // value would dump the full table. Every GET endpoint must use this helper.
  function clampLimit(raw, fallback = 10) {
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(1, Math.min(parsed, 100));
  }

  // PERF (audit P-M17): short shared-cache TTL for the read endpoints. The
  // leaderboard top-N and stats change only on insert, so a 30s browser/CDN
  // cache is safe; staleness is bounded and any insert invalidates the
  // server-side stats cache (database.js). 0 disables caching (mutations).
  const CACHE_MAX_AGE_SECONDS = 30;

  // PERF (audit P-M17): send a JSON response with Cache-Control + a strong
  // ETag, and honor If-None-Match with a 304 when the client's copy is still
  // fresh. Centralizes the caching policy for every route so it can't drift.
  //
  // @param {object} req express request (for If-None-Match)
  // @param {object} res express response
  // @param {object} body JSON-serializable payload
  // @param {number} [maxAgeSeconds] Cache-Control max-age (0 = no-store)
  function sendJson(req, res, body, maxAgeSeconds = CACHE_MAX_AGE_SECONDS) {
    const directive =
      maxAgeSeconds > 0
        ? `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds * 2}`
        : "no-store";
    res.set("Cache-Control", directive);

    const etag = `"${createHash("sha1").update(JSON.stringify(body)).digest("base64")}"`;
    res.set("ETag", etag);

    // Conditional request: client already holds this exact representation.
    const ifNoneMatch = req.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && ifNoneMatch.includes(etag.replace(/"/g, ""))) {
      return res.status(304).end();
    }

    return res.status(200).json(body);
  }

  // GET /leaderboard - Retrieve top scores
  app.get("/leaderboard", async (req, res) => {
    try {
      const limit = clampLimit(req.query.limit); // clamped to [1, 100]
      const scores = await getTopScores(db, limit);

      if (DEBUG_LEADERBOARD) {
        console.log("[Leaderboard][server][GET] top scores:", scores);
      }

      // PERF (audit P-M17): cacheable read — short shared-cache TTL + ETag.
      sendJson(req, res, scores);
    } catch (error) {
      console.error("Error fetching leaderboard:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // POST /leaderboard - Submit a new score (stricter per-IP rate limit)
  app.post("/leaderboard", submitLimiter, async (req, res) => {
    try {
      // SECURITY (stored XSS + input validation): validate and sanitize the
      // entire body with the shared module before anything touches the DB.
      // Only the sanitized `data` is persisted; the raw request body is
      // never stored or forwarded.
      const result = validateSubmission(req.body);

      if (DEBUG_LEADERBOARD) {
        console.log("[Leaderboard][server][POST] incoming body:", JSON.stringify(req.body));
      }

      if (!result.valid) {
        return res.status(400).json({ message: "Invalid score data", errors: result.errors });
      }

      const newScore = {
        ...result.data,
        date: new Date().toISOString().split("T")[0], // Server-assigned date
      };

      const scoreId = await insertScore(db, newScore);

      // PERF (audit P-H7 / P-L4): compute the new row's rank with the O(log n)
      // COUNT-based helper instead of a second ROW_NUMBER query over the table.
      const rank = await getRankForScore(db, newScore.score);

      // Mutation response: no-store (never cache a submission's rank) + 201.
      // ETag/If-None-Match are GET-only, so this path sets Cache-Control only.
      res.set("Cache-Control", "no-store");
      res.status(201).json({
        message: "Score submitted successfully",
        rank,
        id: scoreId,
      });
    } catch (error) {
      console.error("Error submitting score:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // GET /leaderboard/stats - Get leaderboard statistics
  app.get("/leaderboard/stats", async (req, res) => {
    try {
      // PERF (audit P-M11/P-M17): stats are memoized in database.js (TTL +
      // invalidated on insert) and now also cache-controlled + ETagged here.
      const stats = await getStatistics(db);
      sendJson(req, res, stats);
    } catch (error) {
      console.error("Error fetching statistics:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // GET /leaderboard/gpu/:gpu - Get scores for specific GPU
  app.get("/leaderboard/gpu/:gpu", async (req, res) => {
    try {
      const gpu = req.params.gpu;
      const limit = clampLimit(req.query.limit); // clamped to [1, 100]
      // PERF (audit P-M12): delegate to the shared database.js helper (single
      // source of truth for the COUNT-based rank query) instead of inlining SQL.
      const scores = await getScoresByGpu(db, gpu, limit);
      sendJson(req, res, scores);
    } catch (error) {
      console.error("Error fetching GPU scores:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // GET /leaderboard/cpu/:cores - Get scores for specific CPU core count
  app.get("/leaderboard/cpu/:cores", async (req, res) => {
    try {
      const cores = parseInt(req.params.cores);
      const limit = clampLimit(req.query.limit); // clamped to [1, 100]
      // PERF (audit P-M12): delegate to the shared database.js helper.
      const scores = await getScoresByCpuCores(db, cores, limit);
      sendJson(req, res, scores);
    } catch (error) {
      console.error("Error fetching CPU scores:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  // GET /leaderboard/score/:id - Get specific score by ID
  app.get("/leaderboard/score/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      // PERF + correctness (audit P-M12, finding TEST-T1-F1): delegate to the
      // shared helper, which now returns the row's TRUE global rank (the old
      // inline ROW_NUMBER-after-WHERE always reported rank 1).
      const score = await getScoreById(db, id);

      if (!score) {
        return res.status(404).json({ message: "Score not found" });
      }

      sendJson(req, res, score);
    } catch (error) {
      console.error("Error fetching score:", error);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  return { app, db };
}

// --- ENTRY POINT ---
// Boot + listen only when this file is executed directly (`node server.js`,
// `npm run dev:api`, `npm run server`). When imported — e.g. by the Vitest +
// Supertest suite — the module has no side effects: the old top-level
// init()/listen() ran on every import, which made the API impossible to test
// without binding a real port (testing report T0-2 / Tier 2 prerequisite).
const isMainModule = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isMainModule) {
  const port = process.env.PORT || 3000; // M33: PORT now configurable
  createApp()
    .then(({ app }) => {
      console.log("Database initialized successfully");
      app.listen(port, () => {
        console.log(`Server listening at http://localhost:${port}`);
      });
    })
    .catch((error) => {
      console.error("Failed to start server:", error);
      process.exit(1);
    });
}

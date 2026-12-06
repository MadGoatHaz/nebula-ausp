import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../server.js";
import { insertScore } from "../../src/core/database.js";

// DB-OPT-01: integration tests for the P-M17 caching / compression work —
// Cache-Control + ETag on cacheable reads, If-None-Match → 304, gzip
// compression, and no-store on the mutation response. This suite owns its own
// app instance (fresh in-memory DB) so its rate-limiter budget is independent
// of api.smoke.test.js. Padding rows are inserted directly via insertScore to
// stay under the POST rate limit (5/min).
describe("leaderboard API caching + compression (DB-OPT-01)", () => {
  let app;
  let db;

  beforeAll(async () => {
    ({ app, db } = await createApp(":memory:"));
  });

  afterAll(async () => {
    await db.close();
  });

  const validSubmission = {
    name: "CacheTest",
    score: 5000,
    system: {
      gpu: "Test GPU",
      cpuCores: 8,
      os: "TestOS",
      browser: "Vitest",
      browserVersion: "0.0.0",
      memory: 16,
      screenResolution: "1920x1080",
      architecture: "x64",
    },
  };

  // --- Cache-Control + ETag on cacheable reads ----------------------------

  it("GET /leaderboard sets Cache-Control + a strong ETag", async () => {
    const res = await request(app).get("/leaderboard");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("public");
    expect(res.headers["cache-control"]).toContain("max-age=30");
    expect(res.headers.etag).toMatch(/^"[^"]+"$/); // quoted, strong ETag
  });

  it("GET /leaderboard returns 304 (empty body) when If-None-Match matches", async () => {
    const first = await request(app).get("/leaderboard");
    const etag = first.headers.etag;
    expect(etag).toBeDefined();

    const conditional = await request(app)
      .get("/leaderboard")
      .set("If-None-Match", etag);
    expect(conditional.status).toBe(304);
    expect(conditional.text).toBe(""); // 304 carries no body
  });

  it("GET /leaderboard returns 200 when If-None-Match does NOT match", async () => {
    const res = await request(app)
      .get("/leaderboard")
      .set("If-None-Match", '"stale-etag-that-does-not-match"');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("GET /leaderboard/stats is cacheable + ETagged", async () => {
    const res = await request(app).get("/leaderboard/stats");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("max-age=30");
    expect(res.headers.etag).toBeDefined();
  });

  // --- Mutation response is never cached ----------------------------------

  it("POST /leaderboard is no-store (201, mutation never cached)", async () => {
    const res = await request(app).post("/leaderboard").send(validSubmission);
    expect(res.status).toBe(201);
    // The key guarantee: a mutation response is never cacheable. (Express may
    // still attach its automatic weak ETag; that is irrelevant under no-store.)
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.rank).toBeTypeOf("number");
  });

  // --- Compression (P-M17) -------------------------------------------------

  it("gzip-compresses a large JSON response when the client accepts it", async () => {
    // Pad the table so the top-100 JSON body clears compression's ~1 kB floor.
    // Direct insertScore keeps us under the POST rate limiter.
    for (let i = 0; i < 60; i++) {
      await insertScore(db, {
        ...validSubmission,
        name: `PaddingEntryNumber${String(i).padStart(3, "0")}`,
        score: 1000 + i,
        date: "2026-01-01", // insertScore requires the NOT NULL date column
      });
    }

    const res = await request(app)
      .get("/leaderboard?limit=100")
      .set("Accept-Encoding", "gzip");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    // supertest/superagent inflates gzip transparently, so the parsed body is
    // still valid JSON — proves the compressed payload round-trips.
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(1);
  });

  it("does not compress when the client does not accept gzip", async () => {
    const res = await request(app)
      .get("/leaderboard?limit=100")
      .set("Accept-Encoding", "identity");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
  });
});
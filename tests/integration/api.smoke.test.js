import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { createApp } from "../../server.js";

// API smoke test (testing report T0-2 enabler + Tier 2 starter): proves the
// createApp(dbPath) factory works under Vitest + Supertest against an
// isolated in-memory SQLite database — no port bound, and the working-tree
// leaderboard.db is never touched. Deeper route/validation coverage lands
// in Phase T3.
describe("leaderboard API smoke test", () => {
  let app;
  let db;

  beforeAll(async () => {
    ({ app, db } = await createApp(":memory:"));
  });

  afterAll(async () => {
    await db.close();
  });

  it("boots from the factory without binding a port", () => {
    expect(app).toBeDefined();
    expect(typeof app.listen).toBe("function");
  });

  it("sends security headers (helmet wired)", async () => {
    const res = await request(app).get("/leaderboard");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("GET /leaderboard returns 200 + empty array on a fresh database", async () => {
    const res = await request(app).get("/leaderboard");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("POST /leaderboard inserts a valid submission (201, rank + id)", async () => {
    const res = await request(app)
      .post("/leaderboard")
      .send({
        name: "SmokeTest",
        score: 424242,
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
      });
    expect(res.status).toBe(201);
    expect(res.body.id).toBeTypeOf("number");
    expect(res.body.rank).toBe(1);
  });

  it("GET /leaderboard reflects the inserted score with rank", async () => {
    const res = await request(app).get("/leaderboard");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].name).toBe("SmokeTest");
    expect(res.body[0].score).toBe(424242);
    expect(res.body[0].rank).toBe(1);
  });

  it("POST /leaderboard rejects XSS-style names with 400 + errors[] (C1 guard)", async () => {
    const res = await request(app)
      .post("/leaderboard")
      .send({ name: "<script>alert(1)</script>", score: 10 });
    expect(res.status).toBe(400);
    expect(Array.isArray(res.body.errors)).toBe(true);
  });

  it("GET /leaderboard clamps a negative limit (S-H5 full-dump guard)", async () => {
    const res = await request(app).get("/leaderboard?limit=-5");
    expect(res.status).toBe(200);
    expect(res.body.length).toBeLessThanOrEqual(1);
  });
});

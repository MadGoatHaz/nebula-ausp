import request from "supertest";
import { createApp } from "../../server.js";
import { insertScore } from "../../src/core/database.js";

const { app, db } = await createApp(":memory:");
// Pad with 60 rows directly (bypasses HTTP rate limiter).
for (let i = 0; i < 60; i++) {
  await insertScore(db, {
    name: `PaddingEntryNumber${String(i).padStart(3, "0")}`,
    score: 1000 + i,
    date: "2026-01-01",
    system: { gpu: "Test GPU", cpuCores: 8, os: "TestOS", browser: "Vitest", browserVersion: "0.0.0", memory: 16, screenResolution: "1920x1080", architecture: "x64" },
  });
}

const res = await request(app).get("/leaderboard?limit=100").set("Accept-Encoding", "gzip");
console.log("status:", res.status);
console.log("content-encoding:", res.headers["content-encoding"]);
console.log("content-length:", res.headers["content-length"]);
console.log("body type:", typeof res.body, Array.isArray(res.body) ? "array len " + res.body.length : "");
console.log("body[0]:", JSON.stringify(res.body?.[0] ?? null).slice(0, 80));
console.log("cache-control:", res.headers["cache-control"]);
console.log("etag:", res.headers.etag);

// identity (no compress)
const res2 = await request(app).get("/leaderboard?limit=100").set("Accept-Encoding", "identity");
console.log("---identity---");
console.log("content-encoding:", res2.headers["content-encoding"]);

// 304 conditional
const etag = res.headers.etag;
const res3 = await request(app).get("/leaderboard?limit=100").set("If-None-Match", etag);
console.log("---conditional---");
console.log("304 status:", res3.status, "body:", JSON.stringify(res3.text));

await db.close();
console.log("DONE");
